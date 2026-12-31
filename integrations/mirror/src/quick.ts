/**
 * The mirror's two layers.
 *
 * QUICK answers every turn at once, out of what the mirror already knows. What
 * it cannot do it hands to the full assistant, says so in one line, and stays
 * free to talk. The full assistant's result goes on the glass and is spoken at
 * the next pause.
 *
 * A completed display change answers a turn without speech. Nothing here
 * closes the conversation.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { genId } from "../../../src/util/ids.ts";
import { mirrorConfig } from "../config.ts";
import { quickNotes } from "./quick-brief.ts";
import { hasPublicPhrase, privateRequest as needsPrivacy, privateForRoom } from "./quick-memory.ts";
import type { QuickModel } from "./quick-model.ts";
import {
  ANSWER_CHARS,
  COMMAND_CHARS,
  STATUS_CHARS,
  shortAnswer,
  supported,
} from "./quick-speech.ts";
import { type Alarm, duration, timerLabel, timerName, timerNotes } from "./quick-timers.ts";
import type { QuickToolHandlers, ReplyChoice, ToolReply } from "./quick-tools.ts";
import type { MirrorStore } from "./store.ts";
import { isPromise } from "./utterance.ts";

/** What the orchestrator gives a turn (see MirrorOrchestrator). */
interface QuickHost {
  onTurnStarted(turnId: string): void;
  onModelTextDelta(turnId: string, delta: string, complete?: boolean): void;
  onModelPhase(turnId: string, phase: "working"): void;
  /** The "I'll find out" just said has someone working on it. */
  promiseKept(): void;
  answeredQuietly?(turnId: string, reason: "glass" | "dismiss"): void;
  deliver(text: string, turnId?: string): Promise<unknown>;
  onTurnSettled(
    turnId: string,
    outcome: "delivered" | "silent" | "error" | "interrupted",
  ): Promise<void>;
  /** How much longer what is being said has to play. */
  playingMs?(): number;
  /** Nothing is being asked, answered or said. */
  idle(): boolean;
  /** Say something nobody just asked for: a timer, a handed-over result. */
  announce(line: string): Promise<boolean>;
  /** They ended the conversation: results stay silent on the glass. */
  sentAway(): boolean;
}

type ReadyScreens = {
  list(): string[];
  show(name: string): { ok: boolean; onGlass: string; say?: string };
};

export type QuickDeps = {
  config: Config;
  store: MirrorStore;
  host: QuickHost;
  model: QuickModel;
  /**
   * Give a task to the full assistant's session.
   * `jobId` comes back with the turn that takes the task up.
   */
  handOver(task: string, jobId: string): void;
  screens?: ReadyScreens | null;
  /** Send what a tool just changed to the glass now, not at the next drain. */
  flush?(): void;
  /** What the house shares (quick-memory.ts). */
  memory?: {
    recall(words: string): Promise<string[]>;
    remember(theirs: string, mine: string): void;
  } | null;
  now?: () => number;
  /** How often a waiting result looks for a pause. */
  pauseEveryMs?: number;
  /** How long the glass is left alone after someone else's words. */
  afterTheirsMs?: number;
};

/** Where a handed task came from, so its answer is not dropped into other talk. */
type Asked = {
  /** How often anyone had spoken when it was asked. */
  heard: number;
  /** "the flight": what to call it if the talk has moved on. */
  about: string;
  /** They said goodbye since: the answer goes on the glass only. */
  left: boolean;
  detail: boolean;
};

type Removed = Alarm & { removedAtMs: number };
type SavedTimers = { armed: Alarm[]; removed: Removed[]; next?: number };

/** One turn of the quick voice, while it is being written. */
type Turn = {
  id: string;
  words: string;
  heard: number;
  spoken: string;
  /** Hold the short answer until we can check tool results and sentence boundaries. */
  held: string;
  cleared: string[];
  choice?: ReplyChoice;
  rewriting: boolean;
  listed?: boolean;
  reading?: string;
  glass: boolean;
  privateRequest: boolean;
  /** A tool answered that it did not do it. */
  failed: boolean;
  /** Text after a tool that worked is the model closing up: not said. */
  muted: boolean;
  calls: number;
  /** Tool calls the model began; one that never arrives was refused. */
  begun: number;
  handed: boolean;
  /** Said after the reply when what it asked for did not happen. */
  correction: string;
};

export const MIRROR_PRIVACY_REPLY = "I keep private things off the mirror, so ask me by text.";

/** A result nobody heard a pause for in this long stays on the glass only. */
const SPEAK_WITHIN_MS = 5 * 60_000;
/** A timer keeps trying to be heard this long, then stays up as overdue. */
const RING_FOR_MS = 10 * 60_000;
const HEARD_STAYS_MS = 3 * 60_000;
const OVERDUE_STAYS_MS = 12 * 3_600_000;
/** A conversation this long quiet is over: the next starts clean. */
const FORGET_AFTER_MS = 3 * 60_000;
const MAX_TURNS = 16;
/** A due timer waits for what is being said and this much more, for nothing else. */
const RING_WAITS_MS = 5_000;
const AFTER_THEIRS_MS = 1_500;
const UNDO_MS = 15 * 60_000;
const TIMER_PREFIX = "quick-timer-";

/** "flight" and "my flight" are both "the flight"; with no topic, their words. */
function aboutWhat(topic: string, words: string): string {
  const named = topic
    .trim()
    .replace(/[.?!:]+$/, "")
    .replace(/^(the|a|an|my|your|their)\s+/i, "")
    .slice(0, 40);
  if (named) return `the ${named}`;
  const said = words
    .trim()
    .replace(/[.?!]+$/, "")
    .split(/\s+/);
  return `"${said.slice(0, 8).join(" ")}${said.length > 8 ? "\u2026" : ""}", which`;
}

export class QuickLayer {
  private queue: Array<{ words: string; eventId: string }> = [];
  private running = false;
  private stops = 0;
  private turns = 0;
  private turn: Turn | null = null;
  private rings = new Map<string, ReturnType<typeof setTimeout>>();
  private news: string[] = [];
  /** Tasks handed over and not yet answered. A quiet one owes nothing aloud. */
  private handed: Array<Asked & { id: string; task: string; quiet: boolean }> = [];
  /** The full session's turns that carry handed tasks. */
  private taken = new Map<
    string,
    { quiet: boolean; answered: boolean; ids: string[]; from: Asked }
  >();
  private heard = 0;
  private heardAt = 0;
  private cardIds = new Map<string, string>();
  private nextCard = 1;

  /** Recheck the last action against current state on each turn. */
  private lastAction:
    | { kind: "timer" | "sent" }
    | { kind: "removed"; ids: string[] }
    | { kind: "screen"; name: string }
    | null = null;
  private removed: Removed[] = [];
  private purge: ReturnType<typeof setTimeout> | undefined;
  private nextTimer = 1;
  /** A choice counts only on the next turn, for the same tied timers. */
  private timerChoice?: { turn: number; group: string };
  private lastAlarm: { line: string; at: number } | null = null;
  private alarms = new Map<string, Alarm>();
  /** Timers that have run out and have not yet been heard. */
  private due = new Set<string>();
  private forgetting: ReturnType<typeof setTimeout> | null = null;
  private waits = new Set<ReturnType<typeof setTimeout>>();
  private readonly now: () => number;

  constructor(private readonly deps: QuickDeps) {
    this.now = deps.now ?? Date.now;
    this.rearmTimers();
  }

  /** Words to answer. While a reply is being written they wait and go together. */
  ask(words: string, eventId: string): void {
    this.heard += 1;
    this.heardAt = this.now();
    this.queue.push({ words, eventId });
    void this.run();
  }

  /** A goodbye: what they asked for still arrives, without a voice. */
  leave(): void {
    this.lastAction = null;
    for (const job of this.handed) job.left = true;
    for (const turn of this.taken.values()) turn.from.left = true;
  }

  /** A clear stop: the reply being written and everything handed over. Timers stay. */
  stop(closing = false): void {
    this.lastAction = null;
    this.stops += 1;
    this.queue = [];
    if (this.running) this.deps.model.stop();
    // Settled here and now, whatever the model was doing: an unsettled turn
    // would hold back a ring.
    if (this.turn) void this.deps.host.onTurnSettled(this.turn.id, "interrupted");
    this.turn = null;
    if (this.handed.length) {
      this.safely(() => this.deps.store.removeContent("quick-working", "quick.stop"));
    }
    this.handed = [];
    this.taken.clear();
    this.clearWaits();
    if (closing) return;
    // A stop ends a ringing timer; one still counting goes on.
    this.safely(() => {
      for (const content of this.deps.store.listContent()) {
        if (!content.id.startsWith(TIMER_PREFIX)) continue;
        const { endsAtMs } = content.props as { endsAtMs: number };
        if (endsAtMs <= this.now()) this.drop(content.id);
      }
    });
    for (const id of this.due) this.drop(id);
  }

  /** The daemon is stopping: the model's process goes too. */
  close(): void {
    clearTimeout(this.purge);
    if (this.forgetting) clearTimeout(this.forgetting);
    for (const timer of this.rings.values()) clearTimeout(timer);
    this.due.clear();
    this.stop(true);
    this.deps.model.close();
  }

  /** How many handed-over tasks are still out. */
  pending(): number {
    return this.handed.length;
  }

  private async run(): Promise<void> {
    if (this.running || this.queue.length === 0) return;
    this.running = true;
    const stops = this.stops;
    const words = this.queue
      .splice(0)
      .map((a) => a.words)
      .join(" ");
    const privateRequest = needsPrivacy(words);
    const repeat =
      /^(?:sorry[, ]+)?(?:what (?:did|do) you (?:say|mean)|what was that|say (?:that|it) again)[?.!]*$/i.test(
        words,
      )
        ? this.recentAlarm()
        : null;
    const turn: Turn = {
      id: genId("quick"),
      words,
      heard: this.heard,
      spoken: "",
      held: "",
      privateRequest,
      cleared: [],
      rewriting: false,
      glass: false,
      failed: false,
      muted: false,
      calls: 0,
      begun: 0,
      handed: false,
      correction: "",
    };
    this.turn = turn;
    const host = this.deps.host;
    if (this.forgetting) clearTimeout(this.forgetting);
    this.forgetting = null;
    try {
      this.turns += 1;
      host.onTurnStarted(turn.id);
      const write = (text: string) => this.write(turn, text);
      // An explicit private request needs neither a search nor a model.
      // In particular it must not become context for the next speaker.
      const direct = turn.privateRequest ? MIRROR_PRIVACY_REPLY : repeat;
      if (direct) {
        write(direct);
        await host.deliver(direct, turn.id);
        await host.onTurnSettled(turn.id, "delivered");
        return;
      }
      const recalled = this.deps.memory ? await this.deps.memory.recall(words) : [];
      if (stops !== this.stops) return;
      const result = await this.deps.model.ask(
        this.message(words, recalled),
        (delta, complete) => {
          if (turn.muted || stops !== this.stops) return;
          turn.held += delta;
          // A finished text-only step needs neither a tool result nor the
          // session's final receipt. Keep drafts and tool turns behind the checks.
          if (complete && !turn.spoken && !turn.begun && !turn.calls && !turn.held.includes("\n")) {
            const line = shortAnswer(turn.held);
            if (line && !isPromise(line)) this.write(turn, line, true);
          }
        },
        () => {
          if (!turn.choice) host.onModelPhase(turn.id, "working");
          turn.muted = !!turn.choice || !!turn.correction || turn.held.trim() !== "";
          turn.begun += 1;
        },
      );
      if (stops !== this.stops) return;
      if (this.lastAlarm && this.lastAlarm.at <= this.heardAt) this.lastAlarm = null;
      if (!turn.begun && !turn.spoken && !turn.held) turn.held = result;
      if (turn.reading && !turn.privateRequest) {
        const answer = await this.readCard(turn);
        if (stops !== this.stops) return;
        if (answer) turn.correction = answer;
        else {
          // Forward the original public question once, never the model's guess.
          try {
            if (!turn.handed) this.handOn(turn, turn.words);
            this.lastAction = { kind: "sent" };
            this.safely(() => this.deps.flush?.());
            turn.correction = "Let me check.";
          } catch {
            turn.correction = "I don't have that.";
          }
        }
      }
      if (!turn.choice && turn.begun > turn.calls) {
        turn.correction ||= "Sorry, that part didn't work.";
        turn.held = "";
      }
      if (turn.privateRequest) {
        // Do not release a guess, a promise of private work, or an error.
        turn.held = "";
        turn.correction = MIRROR_PRIVACY_REPLY;
      }
      if (
        turn.choice?.kind === "dismiss" ||
        (turn.glass && !turn.failed && !turn.handed && !turn.correction && !turn.spoken)
      ) {
        if (turn.choice?.kind === "dismiss") {
          this.leave();
          host.answeredQuietly?.(turn.id, "dismiss");
        }
        await host.onTurnSettled(turn.id, "delivered");
        return;
      }
      if ((turn.held || turn.handed || turn.choice) && !turn.spoken && !turn.correction) {
        const line = await this.spokenAnswer(turn);
        if (stops !== this.stops) return;
        write(line);
      }
      if (turn.correction) write(`${turn.spoken ? " " : ""}${turn.correction}`);
      let reply = turn.spoken.trim();
      if (!reply) {
        reply = turn.failed
          ? "Sorry, that didn't work."
          : turn.calls
            ? "Done."
            : "Sorry, say that again?";
      }
      await host.deliver(reply, turn.id);
      // A handed task's answer is the full session's, and is not kept here.
      if (!turn.handed && !turn.privateRequest) this.deps.memory?.remember(words, reply);
      if (turn.handed) host.promiseKept();
      await host.onTurnSettled(turn.id, "delivered");
    } catch (err) {
      if (stops !== this.stops) return;
      if (turn.privateRequest && !turn.spoken) {
        this.write(turn, MIRROR_PRIVACY_REPLY);
        await host.deliver(MIRROR_PRIVACY_REPLY, turn.id);
        await host.onTurnSettled(turn.id, "delivered");
        return;
      }
      console.warn(`[mirror] quick turn failed: ${(err as Error).message.slice(0, 160)}`);
      await host.onTurnSettled(turn.id, "error");
    } finally {
      this.turn = null;
      this.running = false;
      this.forgetLater();
      void this.run();
    }
  }

  private write(turn: Turn, text: string, complete = false): void {
    turn.spoken += text;
    this.deps.host.onModelTextDelta(turn.id, text, complete);
  }

  /** Recheck a recorded change against the store. Only the model can say
   * whether the speaker was challenging it. */
  private status(id?: string): string | undefined {
    const action = this.lastAction;
    if (id || action?.kind === "timer") {
      const now = this.now();
      const timers = this.timers();
      if (id) {
        const timer = timers.find((t) => t.ref === id);
        if (!timer) {
          this.pruneRemoved();
          const removed = this.removed.find((t) => t.ref === id);
          if (!removed) return "I can't find that timer.";
          const left = removed.endsAtMs - now;
          return left > 0
            ? `It's cleared, with ${duration(left)} until the original end.`
            : "That timer's time is up.";
        }
        if (timer.endsAtMs <= now) return "That timer is finished.";
        return `It has ${duration(timer.endsAtMs - now)} left.`;
      }
      const running = timers.filter((timer) => timer.endsAtMs > now);
      if (running.length === 0) return "There's no timer running.";
      if (running.length === 1) return `It has ${duration(running[0]!.endsAtMs - now)} left.`;
      return `There are ${running.length} timers running.`;
    }
    if (action?.kind === "screen") {
      const shown = this.deps.store.listContent().some((c) => c.id === `ready:${action.name}`);
      return shown ? `The ${action.name} screen is up.` : "That screen isn't up.";
    }
    if (action?.kind === "sent" && this.handed.length) return "It's already been passed on.";
    if (action?.kind === "removed") {
      return this.deps.store.listContent().some((c) => action.ids.includes(c.id))
        ? "It's on the screen."
        : "It's off the screen.";
    }
    return undefined;
  }

  private evidence(): string {
    const cards = this.publicCards()
      .map((card) => card.body)
      .join("\n");
    return [cards.slice(0, 3000), this.notes()].join("\n");
  }

  /** A complete read-only response can play while the model ends its turn. */
  private readyReply(turn: Turn, choice: ReplyChoice): string | undefined {
    if (choice.kind === "detail") return turn.held;
    if (choice.kind === "status") {
      const status = this.status(choice.id);
      if (status)
        return choice.mistake ? `Sorry, ${status[0]!.toLowerCase()}${status.slice(1)}` : status;
    }
    if (choice.kind === "correction" && !turn.held.includes("\n")) {
      const prefix = choice.mistake ? "Sorry, " : "";
      const line = shortAnswer(turn.held, STATUS_CHARS - prefix.length);
      if (line && !isPromise(line) && supported(line, this.evidence())) return prefix + line;
    }
    return undefined;
  }

  /** A second pass can shorten an answer but cannot run another tool. */
  private async spokenAnswer(turn: Turn): Promise<string> {
    const text = turn.held.trim();
    const choice = turn.choice;
    if (turn.handed) return shortAnswer(text, COMMAND_CHARS) ?? "I'll pass that on.";
    // No matching action? The challenge may be about a displayed fact.
    const correction = choice?.kind === "correction" || choice?.kind === "status";
    const prefix = correction && choice.mistake ? "Sorry, " : "";
    const limit = (correction ? STATUS_CHARS : ANSWER_CHARS) - prefix.length;
    // A draft sometimes includes a separate paragraph of model commentary.
    // Don't let its numbers veto the answer or project the raw draft.
    const opening = text.split(/\n\s*\n/, 1)[0]!.trim();
    const valid = (line: string) =>
      !isPromise(line) &&
      (correction
        ? supported(line, this.evidence())
        : supported(line, text) && supported(opening, line));
    const brief = shortAnswer(text, limit);
    if (opening === text && brief && valid(brief)) return prefix + brief;
    if (!text && !correction) return "Sorry, I can't verify that.";
    turn.rewriting = true;
    const prompt = correction
      ? `Check the disputed fact using only these current notes. Include both values if ambiguous. If nothing applies acknowledge briefly without guessing.\n${this.evidence()}\n`
      : "";
    const length = correction
      ? "One short sentence, 5 to 8 words."
      : "One natural sentence, two if useful. About 140 characters, at most 170.";
    try {
      const summary = await this.deps.model.ask(
        `${prompt}Say just the answer. ${length} Keep each requested fact and unit. Plain text only, absolutely no tools or offers.\n[They said]\n${turn.words}`,
        () => {},
      );
      const line = shortAnswer(summary, limit);
      if (line && valid(line)) return prefix + line;
    } catch {
      // The original answer is still available.
    }
    if (this.turn !== turn) return "";
    if (correction || isPromise(text)) return "Sorry, I can't verify that.";
    if (opening !== text) {
      const answer = shortAnswer(opening, limit);
      if (answer && !isPromise(answer)) return answer;
    }
    if (!privateForRoom(opening) && opening.length <= 4000) {
      this.card("quick-result", "Answer", opening);
      this.deps.flush?.();
      return "The full answer's on screen.";
    }
    return "Sorry, I can't say that here.";
  }

  /** Start clean after a quiet spell, ahead of need, so nobody waits on it. */
  private forgetLater(): void {
    const forget = () => {
      if (this.running) return;
      this.turns = 0;
      this.lastAction = null;
      this.deps.model.reset();
    };
    if (this.turns >= MAX_TURNS) {
      forget();
      return;
    }
    this.forgetting = setTimeout(forget, FORGET_AFTER_MS);
    this.forgetting.unref?.();
  }

  /** What the model's tool calls do. Every one answers at once. */
  tools(): QuickToolHandlers {
    const call = (name: string, run: (turn: Turn) => ToolReply, blocked = false): ToolReply => {
      const turn = this.turn;
      // A call from a reply that was stopped does nothing.
      if (!turn) return { ok: false, text: "They stopped you. Do nothing more." };
      console.log(`[mirror] quick tool ${name}`);
      if (turn.rewriting || turn.choice || (turn.reading && name !== "look_up")) {
        return { ok: false, text: "Read only. No changes. Use the current notes." };
      }
      turn.calls += 1;
      let reply: ToolReply;
      try {
        // A paraphrase can omit the private words. Check both the original
        // request and what would go to the more privileged session.
        if (turn.privateRequest || blocked) {
          turn.privateRequest = true;
          turn.correction = MIRROR_PRIVACY_REPLY;
          reply = { ok: false, text: "Private. Do nothing more." };
        } else if (this.timerChoice?.turn === turn.heard + 1) {
          reply = { ok: false, text: "Wait for their choice." };
        } else {
          reply = run(turn);
        }
      } catch (err) {
        console.warn(`[mirror] quick tool ${name}: ${(err as Error).message.slice(0, 160)}`);
        turn.correction = "Sorry, that didn't take.";
        reply = { ok: false, text: "That did not happen. Add nothing: they are told." };
      }
      if (!turn.privateRequest && (name === "timer" || name === "take_down")) {
        if (turn.cleared.length) turn.correction = this.clearReply(turn.cleared);
        reply.text += `\n${this.notes()}`;
        if (turn.correction) {
          turn.held = "";
          reply.text += "\nAdd nothing.";
        }
      }
      // What did not happen is said here, so the model says no more.
      if (turn.correction) turn.muted = true;
      else if (!reply.ok) turn.muted = false;
      if (!reply.ok) {
        // Whatever it claimed beforehand is never said.
        turn.failed = true;
        turn.held = "";
      }
      // The glass first: it is the quickest sign that something was done.
      if (reply.ok && !turn.choice) {
        this.safely(() => this.deps.flush?.());
        if (turn.glass) this.deps.host.answeredQuietly?.(turn.id, "glass");
        if (name === "timer") this.lastAction = { kind: "timer" };
        else if (turn.handed) this.lastAction = { kind: "sent" };
      }
      return reply;
    };
    return {
      respond: (choice) =>
        call("respond", (turn) => {
          if (turn.glass || turn.handed || turn.correction)
            return { ok: true, text: "Already acted. Do not answer again." };
          turn.choice = choice;
          turn.held = choice.text?.trim() ?? "";
          turn.muted = true;
          const ready = this.readyReply(turn, choice);
          if (ready) this.write(turn, ready, true);
          return { ok: true, text: "Answered. End here." };
        }),
      show_screen: ({ name }) =>
        call("show_screen", (turn) => {
          const shown = this.deps.screens?.show(name.trim().toLowerCase());
          if (shown?.ok) {
            turn.glass = true;
            this.lastAction = { kind: "screen", name: name.trim().toLowerCase() };
            // Kept for the follow-up: "what was the second one?"
            return { ok: true, text: `Done. Add nothing now. It shows: ${shown.onGlass}` };
          }
          turn.correction = shown?.say ?? "That screen isn't ready.";
          return { ok: false, text: turn.correction };
        }),
      take_down: ({ what }) =>
        call("take_down", (turn) =>
          this.takeDown(turn, what.trim().toLowerCase())
            ? { ok: true, text: "Done." }
            : { ok: false, text: "Nothing like that is on the glass. Say so." },
        ),
      timer: ({ minutes, name = "", action = "start", id, by }) =>
        call("timer", (turn) => {
          if (action !== "start" || id !== undefined) {
            this.pruneRemoved();
            const pool = action === "restore" ? this.removed : this.timers();
            const timer = pool.find((t) => t.ref === id);
            if (!timer || action === "start") {
              turn.correction ||= "I couldn't find that timer.";
              return { ok: false, text: "No change. Unknown timer for this action." };
            }
            const now = this.now();
            const left = timer.endsAtMs - now;
            if (action === "clear") {
              const stateOf = (t: Alarm) => (t.endsAtMs > now ? "running" : "finished");
              const state = stateOf(timer);
              const tied = pool.filter(
                (t) =>
                  t.name === timer.name &&
                  t.durationMs === timer.durationMs &&
                  stateOf(t) === state,
              );
              let detail = "";
              if (tied.length > 1) {
                const group = `${state}:${tied.map((t) => t.ref).join(",")}`;
                const chosen =
                  by === "choice" &&
                  this.timerChoice?.turn === turn.heard &&
                  this.timerChoice.group === group;
                if (by !== "all" && !chosen) {
                  this.timerChoice = { turn: turn.heard + 1, group };
                  turn.cleared = [];
                  turn.correction = this.timerQuestion(tied, now);
                  return { ok: false, text: `No change. Asked: ${turn.correction}` };
                }
                detail = ` number ${tied.indexOf(timer) + 1}`;
                if (left > 0) detail += ` with ${duration(left)} left`;
              }
              this.drop(timer.id);
              const label = `the ${state} ${timerLabel(timer)} timer${detail}`;
              turn.cleared.push(label);
              return { ok: true, text: `Removed ${id}, ${label}.` };
            }
            if (left <= 0) {
              turn.correction ||= "That timer's time is up.";
              return { ok: false, text: "The original deadline passed. No change." };
            }
            if (action === "restore") {
              this.removed = this.removed.filter((t) => t.id !== timer.id);
              this.start(timer);
              if (!turn.cleared.length) turn.correction = `It's back with ${duration(left)} left.`;
            } else {
              this.focus(timer);
              turn.correction ||= `${duration(left)} left.`;
            }
            return { ok: true, text: action === "show" ? `Showing ${id}.` : `Restored ${id}.` };
          }
          // "Set a timer for" was cut off: any length would be the model's own.
          if (/\b(for|of|to)\s*[.?!,\u2026-]*\s*$/i.test(turn.words)) {
            turn.correction = "For how long?";
            return { ok: false, text: "No timer was started. Add nothing: they are told." };
          }
          if (!minutes || !(minutes > 0 && minutes <= 1440)) {
            turn.correction = "Sorry, that timer didn't take.";
            return { ok: false, text: "No timer was started. Add nothing: they are told." };
          }
          const durationMs = Math.max(1, Math.round(minutes * 60_000));
          const alarm = {
            id: `${TIMER_PREFIX}${genId("t")}`,
            ref: `t${this.nextTimer++}`,
            name: privateForRoom(name) ? "" : timerName(name),
            durationMs,
            endsAtMs: this.now() + durationMs,
          };
          this.start(alarm);
          // Keep the confirmation shorter than the countdown.
          const length = duration(durationMs);
          const named = alarm.name ? `${length} for ${alarm.name}` : `${length}, starting now`;
          turn.correction =
            durationMs < 5_000 ? "Set." : `${named.length < COMMAND_CHARS ? named : length}.`;
          return { ok: true, text: turn.correction };
        }),
      look_up: ({ id }) =>
        call("look_up", (turn) => {
          turn.held = "";
          turn.muted = false;
          const cards = this.publicCards();
          const found = cards.find((card) => card.ref === id);
          turn.reading = id;
          if (found)
            return {
              ok: true,
              text: `${found.body.slice(0, 4000)}\nReturn ONLY the shortest verbatim excerpt answering the question, copied exactly without quotation marks. If absent return only MISSING.`,
            };
          if (cards.length && !turn.listed && id !== "missing") {
            turn.listed = true;
            return {
              ok: true,
              text: `Choose an id or missing:\n${cards.map((c) => `${c.ref} ${c.title}`).join("\n")}`,
            };
          }
          turn.reading = "missing";
          return { ok: true, text: "Answered. End here." };
        }),
      hand_to_edmund: ({ task, topic, detail }) => {
        // A summary of "mail holiday" can look like a request to read mail.
        // Discard the flagged summary AND topic. Only the independently
        // screened original request can go to the full session in this case.
        const words = this.turn?.words ?? "";
        const flagged = needsPrivacy(task) || needsPrivacy(topic ?? "");
        const literal = flagged && hasPublicPhrase(words) && !needsPrivacy(words);
        return call(
          "hand_to_edmund",
          (turn) => {
            this.handOn(turn, literal ? words : task, literal ? "" : topic, detail);
            return { ok: true, text: "He has it and will answer later. Add nothing." };
          },
          flagged && !literal,
        );
      },
    };
  }

  private handOn(turn: Turn, task: string, topic = "", detail = false): void {
    // A model may add an identity to the task. Keep that text off the glass,
    // out of future notes and out of any spoken introduction to the result.
    const heard = new Set(turn.words.toLowerCase().match(/[a-z0-9]+/g));
    const verified = topic
      .toLowerCase()
      .split(/\s+/)
      .every((w) => heard.has(w))
      ? topic
      : "";
    this.hand(`${task}\n\nWhat they said aloud: "${turn.words}"`, {
      heard: turn.heard,
      about: aboutWhat(verified, turn.words),
      left: false,
      detail,
    });
    turn.handed = true;
    this.safely(() => this.card("quick-working", "Working on it", verified || "One moment."));
  }

  /** Armed alarms survive a missing card. Finished cards stay until dismissed. */
  private timers(): Alarm[] {
    const timers = [...this.alarms.values()];
    this.safely(() => {
      for (const card of this.deps.store.listContent()) {
        if (!card.id.startsWith(TIMER_PREFIX) || this.alarms.has(card.id)) continue;
        if (card.component !== "timer") continue;
        const { label, endsAtMs, durationMs } = card.props;
        if (endsAtMs > this.now()) continue;
        timers.push({
          id: card.id,
          ref: card.props.timerId ?? `f${card.revision}`,
          name: timerName(label),
          endsAtMs,
          durationMs: durationMs ?? Math.max(1, endsAtMs - card.createdAtMs),
        });
      }
    });
    return timers.sort((a, b) => a.endsAtMs - a.durationMs - (b.endsAtMs - b.durationMs));
  }

  /** Round only when the difference still comes through. */
  private timerQuestion(tied: Alarm[], now: number): string {
    if (tied.length > 3) return "Which one? They're on the glass.";
    const minutes = tied.map((t) => Math.round(Math.abs(t.endsAtMs - now) / 60_000));
    const times = tied.map((t, i) => {
      const m = minutes[i]!;
      const exact = !m || minutes.indexOf(m) !== minutes.lastIndexOf(m);
      return duration(exact ? Math.abs(t.endsAtMs - now) : m * 60_000);
    });
    if (new Set(times).size < times.length)
      return tied.length === 2
        ? "The older one or the newer one?"
        : "The oldest, middle or newest?";
    const [first, second, third] = times;
    if (tied[0]!.endsAtMs <= now)
      return `Did it finish ${first}${third ? `, ${second},` : ""} or ${third ?? second} ago?`;
    return third
      ? `The one with ${first} left, ${second}, or ${third}?`
      : `The one with ${first} left or the one with ${second}?`;
  }

  private clearReply(cleared: string[]): string {
    const rest = this.timers();
    if (cleared.length > 1 && !rest.length) return `Cleared all ${cleared.length} timers.`;
    const running = rest.filter((t) => t.endsAtMs > this.now()).map(timerLabel);
    const reply = `Cleared ${cleared.join(" and ")}`;
    if (!running.length) return `${reply}.`;
    const which = [...new Set(running)].join(" and ");
    return `${reply}, leaving the ${which} timer${running.length === 1 ? "" : "s"} running.`;
  }

  private recentAlarm(): string | undefined {
    if (this.lastAlarm && this.now() - this.lastAlarm.at < 60_000) return this.lastAlarm.line;
  }

  private notes(): string {
    return timerNotes(
      this.timers().filter((t) => !privateForRoom(t.name)),
      this.removed.filter((t) => !privateForRoom(t.name)),
      this.now(),
    );
  }

  private focus(alarm: Alarm): void {
    for (const card of this.deps.store.listContent()) {
      if (card.priority !== 81 || card.id === alarm.id) continue;
      const other = this.alarms.get(card.id);
      if (other) this.showTimer(other);
    }
    this.showTimer(alarm, "focus");
  }

  /** Screen dismissal cannot cancel a timer. */
  private takeDown(turn: Turn, what: string): boolean {
    const all = /^(?:all|everything|screen|the screen|that|this|it)$/.test(what);
    const removed: string[] = [];
    for (const { id } of this.deps.store.listContent()) {
      const ours = id.startsWith("ready:") || id.startsWith("quick-");
      const named = id === `ready:${what}`;
      if (!(named || (all && ours && !id.startsWith(TIMER_PREFIX)))) continue;
      if (this.deps.store.removeContent(id, "quick.take_down")) removed.push(id);
    }
    if (all)
      removed.push(...this.deps.store.dismissAnswers("quick.take_down", { keepTimers: true }));
    turn.glass = removed.length > 0;
    if (turn.glass) this.lastAction = { kind: "removed", ids: removed };
    return turn.glass;
  }

  private hand(task: string, from: Asked, quiet = false): void {
    const id = genId("job");
    this.handed.push({ ...from, id, task, quiet });
    try {
      this.deps.handOver(task, id);
    } catch (err) {
      this.done([id]);
      throw err;
    }
  }

  /** A turn of the full session began, carrying these hand-overs. */
  started(turnId: string, jobIds: readonly string[] = []): void {
    const tasks = this.handed.filter((t) => jobIds.includes(t.id));
    if (!tasks.length) return;
    this.taken.set(turnId, {
      quiet: tasks.every((t) => t.quiet),
      answered: false,
      ids: tasks.map((t) => t.id),
      from: {
        heard: Math.min(...tasks.map((t) => t.heard)),
        about: [...new Set(tasks.map((t) => t.about))].join(" and "),
        left: tasks.every((t) => t.left),
        detail: tasks.some((t) => t.detail),
      },
    });
  }

  /** That turn ended. Ending with nothing is said out loud, not dropped. */
  settled(turnId: string, outcome: string): void {
    const turn = this.taken.get(turnId);
    if (!turn) return;
    this.taken.delete(turnId);
    if (turn.answered) return;
    this.done(turn.ids);
    if (turn.quiet && outcome !== "error" && outcome !== "interrupted") return;
    this.say("Sorry, I couldn't finish what you asked me to hand over.", turn.from);
  }

  /**
   * Text from the full session. True when it is something asked for here: onto
   * the glass now, spoken at the next pause. Anything else is not ours.
   */
  result(text: string, turnId: string): boolean {
    // Only a turn that took up a task: a brief in the same hour is not its answer.
    const turn = this.taken.get(turnId);
    if (!turn) return false;
    turn.answered = true;
    this.done(turn.ids);
    this.say(text, turn.from);
    return true;
  }

  private done(ids: readonly string[]): void {
    this.handed = this.handed.filter((t) => !ids.includes(t.id));
  }

  private say(text: string, from: Asked): void {
    this.safely(() => {
      if (!this.handed.length) this.deps.store.removeContent("quick-working", "quick.result");
      // On a silent glass the title is all that says whose answer this is.
      const elsewhere = from.left || this.heard > from.heard;
      this.card("quick-result", elsewhere ? `About ${from.about}` : "Edmund", text);
    });
    this.news.push(text.slice(0, 600));
    this.news.splice(0, this.news.length - 3);
    if (!from.left)
      this.atPause(
        from.detail
          ? text
          : (shortAnswer(text, ANSWER_CHARS, true) ?? "The full answer's on screen."),
        from,
      );
  }

  /**
   * Spoken at a pause. When anyone has spoken since it was asked, it waits for
   * their turn to be over, opens with what it is about, and stays silent if the
   * room has gone quiet since.
   */
  private atPause(line: string, from: Asked): void {
    const stops = this.stops;
    const until = this.now() + SPEAK_WITHIN_MS;
    let freeSince = 0;
    const look = async () => {
      // Left, or stopped: the card on the glass is the whole delivery.
      if (stops !== this.stops || this.deps.host.sentAway()) return;
      const moved = this.heard > from.heard;
      if (moved && this.now() - this.heardAt >= FORGET_AFTER_MS) return;
      const free = !this.running && this.deps.host.idle();
      freeSince = free ? freeSince || this.now() : 0;
      const breath = moved ? (this.deps.afterTheirsMs ?? AFTER_THEIRS_MS) : 0;
      if (free && this.now() - freeSince >= breath) {
        const opening = moved ? `About ${from.about} you asked for: ` : "";
        const spoken =
          from.detail || opening.length + line.length <= ANSWER_CHARS ? opening + line : line;
        if (await this.deps.host.announce(spoken)) return;
      }
      if (stops !== this.stops || this.now() >= until) return;
      this.later(() => void look(), this.deps.pauseEveryMs ?? 500);
    };
    void look();
  }

  private start(alarm: Alarm): void {
    this.alarms.set(alarm.id, alarm);
    // Armed before anything is drawn: a screen that refuses the card still rings.
    this.arm(alarm);
    this.saveAlarms();
    this.safely(() => this.showTimer(alarm));
  }

  private showTimer(alarm: Alarm, state?: "focus" | "heard" | "overdue"): void {
    const expiresAtMs =
      state === "heard"
        ? this.now() + HEARD_STAYS_MS
        : state === "overdue"
          ? this.now() + OVERDUE_STAYS_MS
          : alarm.endsAtMs + RING_FOR_MS + 60_000;
    this.deps.store.upsertContent(
      {
        id: alarm.id,
        page: "home",
        zone: "lower_third",
        presentation: "widget",
        component: "timer",
        props: {
          label: alarm.name || duration(alarm.durationMs),
          endsAtMs: alarm.endsAtMs,
          durationMs: alarm.durationMs,
          timerId: alarm.ref,
          heard: state === "heard",
          ...(state === "overdue" ? { detail: "Overdue" } : {}),
        },
        lifespan: "ephemeral",
        priority: state === "focus" ? 81 : 80,
        expiresAtMs,
      },
      "quick.timer",
    );
  }

  private arm(alarm: Alarm): void {
    const timer = setTimeout(
      () => {
        this.due.add(alarm.id);
        void this.sound(alarm);
      },
      Math.max(0, alarm.endsAtMs - this.now()),
    );
    timer.unref?.();
    this.rings.set(alarm.id, timer);
  }

  /**
   * Due until the screen says it played: a wake, a reply, a lost screen or a
   * restart only puts it off.
   */
  private async sound(alarm: Alarm): Promise<void> {
    const length = duration(alarm.durationMs);
    const line = alarm.name
      ? `Your ${alarm.name} timer is done.`
      : `${length} ${/^1 (minute|second)$/.test(length) ? "is" : "are"} up.`;
    let latest = 0;
    while (this.due.has(alarm.id)) {
      if (this.now() >= alarm.endsAtMs + RING_FOR_MS) {
        this.safely(() => this.showTimer(alarm, "overdue"));
        break;
      }
      latest ||= this.now() + (this.deps.host.playingMs?.() ?? 0) + RING_WAITS_MS;
      if ((!this.running && this.deps.host.idle()) || this.now() >= latest) {
        if (await this.deps.host.announce(line)) {
          // Stopped while it played: the stop has already taken it down.
          if (!this.due.has(alarm.id)) return;
          this.lastAlarm = { line, at: this.now() };
          this.safely(() => this.showTimer(alarm, "heard"));
          break;
        }
        latest = 0;
      }
      await Bun.sleep(this.deps.pauseEveryMs ?? 1_000);
    }
    if (!this.due.delete(alarm.id)) return;
    this.rings.delete(alarm.id);
    this.alarms.delete(alarm.id);
    this.safely(() => this.deps.flush?.());
    this.saveAlarms();
  }

  /** Disarm first. A counting timer can still be recovered at the same deadline. */
  private drop(id: string): void {
    clearTimeout(this.rings.get(id));
    this.rings.delete(id);
    this.due.delete(id);
    const alarm = this.alarms.get(id);
    if (alarm && alarm.endsAtMs > this.now())
      this.removed.push({ ...alarm, removedAtMs: this.now() });
    if (this.alarms.delete(id)) this.saveAlarms();
    this.safely(() => this.deps.store.removeContent(id, "quick.timer_off"));
  }

  private alarmFile(): string | null {
    const dir = this.deps.config.paths?.data_dir;
    return dir ? join(dir, "mirror", "timers.json") : null;
  }

  private pruneRemoved(): void {
    const now = this.now();
    this.removed = this.removed.filter((t) => t.removedAtMs + UNDO_MS > now);
    clearTimeout(this.purge);
    const first = this.removed[0];
    if (first) {
      this.purge = setTimeout(() => this.saveAlarms(), first.removedAtMs + UNDO_MS - now);
      this.purge.unref?.();
    }
  }

  private saveAlarms(): void {
    this.pruneRemoved();
    const path = this.alarmFile();
    if (!path) return;
    this.safely(() => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        `${path}.new`,
        JSON.stringify({
          armed: [...this.alarms.values()],
          removed: this.removed,
          next: this.nextTimer,
        }),
        { mode: 0o600 },
      );
      renameSync(`${path}.new`, path);
    });
  }

  /** Timers survive a restart, the ones that ran out while it was down too. */
  private rearmTimers(): void {
    const path = this.alarmFile();
    if (!path || !existsSync(path)) return;
    this.safely(() => {
      const saved = JSON.parse(readFileSync(path, "utf8")) as SavedTimers | Alarm[];
      // The previous format was just the array of armed alarms.
      this.nextTimer = Array.isArray(saved) ? 1 : (saved.next ?? 1);
      this.removed = Array.isArray(saved) ? [] : saved.removed;
      for (const t of this.removed) t.ref ??= `t${this.nextTimer++}`;
      const cards = new Map<string, number>();
      this.safely(() => {
        for (const c of this.deps.store.listContent()) cards.set(c.id, c.createdAtMs);
      });
      for (const alarm of Array.isArray(saved) ? saved : saved.armed) {
        const created = cards.get(alarm.id);
        alarm.durationMs ??=
          Math.max(1, Math.round((alarm.endsAtMs - (created ?? this.now())) / 1000)) * 1000;
        alarm.name = timerName(alarm.name);
        alarm.ref ??= `t${this.nextTimer++}`;
        this.alarms.set(alarm.id, alarm);
        this.arm(alarm);
        if (!created) this.safely(() => this.showTimer(alarm));
      }
      this.saveAlarms();
    });
  }

  private card(id: string, title: string, text: string): void {
    this.deps.store.upsertContent(
      {
        id,
        page: "home",
        zone: "lower_third",
        presentation: "widget",
        component: "text_block",
        props: { eyebrow: title.slice(0, 40), text: text.slice(0, 4000), tone: "default" },
        lifespan: "ephemeral",
        priority: 80,
        expiresAtMs: this.now() + (mirrorConfig(this.deps.config).default_ttl_seconds + 180) * 1000,
      },
      "quick.card",
    );
  }

  /** The notes for this moment, then what they said. */
  message(words: string, memory: string[] = []): string {
    if (needsPrivacy(words)) {
      return "[Private request withheld.]";
    }
    let screens: string[] = [];
    this.safely(() => {
      screens = this.deps.screens?.list() ?? [];
    });
    const notes = quickNotes(this.deps.config, {
      now: this.now(),
      timers: this.notes(),
      lastAction: this.lastAction
        ? `${this.lastAction.kind}. ${this.status() ?? "No longer pending."}`
        : undefined,
      lastAlarm: this.recentAlarm(),
      cards: this.publicCards().map((c) => `- ${c.ref} ${c.body}`),
      screens,
      news: this.news.filter((item) => !privateForRoom(item)),
      pending: this.handed.map((t) => t.about.slice(0, 120)),
      memory: memory.filter((item) => !privateForRoom(item)),
    });
    const options = this.lastAction
      ? "If they reject the last action, even with just a bare negative, use respond(status) alone. A refusal never authorizes undo or dismissal."
      : "Use status only for a timer id from the current list.";
    return `[What the mirror knows]\n${notes}\n\n${options} For a disputed fact, use respond(correction) with the current value from above. For more detail use respond(detail).\n[They said]\n${words}`;
  }

  /** Validate an excerpt against the selected card, even if the glass changed
   * during the request. A paraphrase gets one chance to supply the exact value. */
  private async readCard(turn: Turn): Promise<string | null> {
    const card = () => this.publicCards().find((c) => c.ref === turn.reading);
    const excerpt = (text: string) => {
      const line = text
        .trim()
        .replace(/^["“]|["”]$/g, "")
        .replace(/[.!?]$/, "");
      return line &&
        line.length < STATUS_CHARS &&
        card()?.body.toLowerCase().includes(line.toLowerCase())
        ? `${line}.`
        : null;
    };
    const source = card();
    if (!source || turn.held.trim() === "MISSING") return null;
    const answer = excerpt(turn.held);
    if (answer) return answer;
    turn.rewriting = true;
    try {
      const raw = await this.deps.model.ask(
        `Copy only the exact requested value and units from this card, under 75 characters. No extra words or tools. If absent return only MISSING.\n${source.body.slice(0, 4000)}\n[They said]\n${turn.words}`,
        () => {},
      );
      return raw.trim() === "MISSING" ? null : excerpt(raw);
    } catch {
      return null;
    }
  }

  /** Keep ids stable across reordering. A vanished card never lends its id to a new one. */
  private publicCards() {
    const cards: { ref: string; title: string; body: string }[] = [];
    const ids = new Map<string, string>();
    this.safely(() => {
      for (const content of this.deps.store.listContent()) {
        if (
          content.id.startsWith("system:clock") ||
          content.id.startsWith(TIMER_PREFIX) ||
          content.component === "timer"
        )
          continue;
        const body = `${content.component}: ${JSON.stringify(content.props, (key, value) =>
          /url|image|src|data/i.test(key) ? undefined : value,
        )}`;
        if (privateForRoom(body)) continue;
        const ref = this.cardIds.get(content.id) ?? `c${this.nextCard++}`;
        ids.set(content.id, ref);
        const props = content.props as Record<string, unknown> | undefined;
        const title = [props?.title, props?.eyebrow, props?.text].find(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        );
        cards.push({
          ref,
          title: title?.replace(/\s+/g, " ").slice(0, 48) ?? content.component,
          body,
        });
      }
      this.cardIds = ids;
    });
    return cards;
  }

  private later(run: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.waits.delete(timer);
      run();
    }, ms);
    timer.unref?.();
    this.waits.add(timer);
  }

  private clearWaits(): void {
    for (const timer of this.waits) clearTimeout(timer);
    this.waits.clear();
  }

  private safely(run: () => void): void {
    try {
      run();
    } catch (err) {
      console.warn(`[mirror] quick: ${(err as Error).message.slice(0, 160)}`);
    }
  }
}
