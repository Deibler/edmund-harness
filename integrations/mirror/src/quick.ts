/**
 * The mirror's two layers.
 *
 * QUICK answers every turn at once, out of what the mirror already knows. What
 * it cannot do it hands to the full assistant, says so in one line, and stays
 * free to talk. The full assistant's result goes on the glass and is spoken at
 * the next pause.
 *
 * To the orchestrator a quick turn looks like any other turn, so wake, stop,
 * Close and the never-end-in-silence rules hold for it unchanged. Nothing here
 * can close the conversation.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { genId } from "../../../src/util/ids.ts";
import { mirrorConfig } from "../config.ts";
import { quickNotes } from "./quick-brief.ts";
import { hasPublicPhrase, privateRequest as needsPrivacy, privateForRoom } from "./quick-memory.ts";
import type { QuickModel } from "./quick-model.ts";
import type { QuickToolHandlers, ToolReply } from "./quick-tools.ts";
import type { MirrorStore } from "./store.ts";

/** What the orchestrator gives a turn (see MirrorOrchestrator). */
export interface QuickHost {
  onTurnStarted(turnId: string): void;
  onModelTextDelta(turnId: string, delta: string): void;
  onModelPhase(turnId: string, phase: "working"): void;
  /** The "I'll find out" just said has someone working on it. */
  promiseKept(): void;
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

export type ReadyScreens = {
  list(): string[];
  show(name: string): { ok: boolean; onGlass: string; say?: string };
};

export type QuickDeps = {
  config: Config;
  store: MirrorStore;
  host: QuickHost;
  model: QuickModel;
  /** Give a task to the full assistant's session. */
  /** `jobId` comes back with the turn that takes the task up. */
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
};

/** Words that may be answered with a timer or take_down, so no claim goes out early. */
const MAY_CHANGE_GLASS =
  /\b(timers?|alarms?|countdown|minutes?|seconds?|hours?|take|remove|clear|cancel|dismiss|close|hide|stop|get rid|off|down)\b/i;

/** A timer that has not yet been heard. On disk, so a restart still rings it. */
type Alarm = { id: string; name: string; endsAtMs: number };

/** One turn of the quick voice, while it is being written. */
type Turn = {
  id: string;
  words: string;
  heard: number;
  spoken: string;
  /** Text not yet said, until the tool it may be claiming for has answered. */
  held: string;
  holding: boolean;
  privateRequest: boolean;
  /** A tool answered that it did not do it. */
  failed: boolean;
  /** Text after a tool that worked is the model closing up: not said. */
  muted: boolean;
  /** A tool ran, so the next text is a new sentence. */
  gap: boolean;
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
    for (const job of this.handed) job.left = true;
    for (const turn of this.taken.values()) turn.from.left = true;
  }

  /** A clear stop: the reply being written and everything handed over. Timers stay. */
  stop(): void {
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
    // A stop ends a ringing timer; one still counting goes on.
    this.safely(() => {
      for (const content of this.deps.store.listContent()) {
        if (!content.id.startsWith(TIMER_PREFIX)) continue;
        const { endsAtMs } = content.props as { endsAtMs: number };
        if (endsAtMs <= this.now()) this.drop(content.id);
      }
    });
    for (const id of this.due) this.drop(id);
    this.clearWaits();
  }

  /** The daemon is stopping: the model's process goes too. */
  close(): void {
    this.stop();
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
    const turn: Turn = {
      id: genId("quick"),
      words,
      heard: this.heard,
      spoken: "",
      held: "",
      privateRequest,
      holding: MAY_CHANGE_GLASS.test(words),
      failed: false,
      muted: false,
      gap: false,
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
      if (turn.privateRequest) {
        write(MIRROR_PRIVACY_REPLY);
        await host.deliver(MIRROR_PRIVACY_REPLY, turn.id);
        await host.onTurnSettled(turn.id, "delivered");
        return;
      }
      const recalled = this.deps.memory ? await this.deps.memory.recall(words) : [];
      if (stops !== this.stops) return;
      await this.deps.model.ask(
        this.message(words, recalled),
        (delta) => {
          if (turn.muted || stops !== this.stops) return;
          if (turn.holding) {
            turn.held += delta;
            return;
          }
          if (turn.gap && turn.spoken && !/\s$/.test(turn.spoken)) write(" ");
          turn.gap = false;
          write(delta);
        },
        () => {
          // What was written is a whole sentence: say it while the tool runs.
          host.onModelPhase(turn.id, "working");
          turn.gap = true;
          turn.muted = `${turn.spoken}${turn.held}`.trim() !== "";
          turn.begun += 1;
        },
      );
      if (stops !== this.stops) return;
      if (turn.begun > turn.calls) {
        turn.correction ||= "Sorry, that part didn't work.";
        turn.held = "";
      }
      if (turn.privateRequest) {
        // Do not release a guess, a promise of private work, or an error.
        turn.held = "";
        turn.correction = MIRROR_PRIVACY_REPLY;
      }
      // No tool was called: what was held was only talk.
      this.release(turn);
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

  private write(turn: Turn, text: string): void {
    turn.spoken += text;
    this.deps.host.onModelTextDelta(turn.id, text);
  }

  /** Say what was held, if anything, and hold no more. */
  private release(turn: Turn): void {
    turn.holding = false;
    if (turn.held) this.write(turn, turn.held);
    turn.held = "";
  }

  /** Start clean after a quiet spell, ahead of need, so nobody waits on it. */
  private forgetLater(): void {
    const forget = () => {
      if (this.running) return;
      this.turns = 0;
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
      turn.calls += 1;
      let reply: ToolReply;
      try {
        // A paraphrase can omit the private words. Check both the original
        // request and what would go to the more privileged session.
        if (turn.privateRequest || blocked) {
          turn.privateRequest = true;
          turn.correction = MIRROR_PRIVACY_REPLY;
          reply = { ok: false, text: "Private. Do nothing more." };
        } else {
          reply = run(turn);
        }
      } catch (err) {
        console.warn(`[mirror] quick tool ${name}: ${(err as Error).message.slice(0, 160)}`);
        turn.correction = "Sorry, that didn't take.";
        reply = { ok: false, text: "That did not happen. Add nothing: they are told." };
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
      if (reply.ok) this.safely(() => this.deps.flush?.());
      this.release(turn);
      return reply;
    };
    const done: ToolReply = { ok: true, text: "Done. Add nothing." };
    return {
      show_screen: ({ name }) =>
        call("show_screen", () => {
          const shown = this.deps.screens?.show(name.trim().toLowerCase());
          if (shown?.ok) {
            // Kept for the follow-up: "what was the second one?"
            return { ok: true, text: `Done. Add nothing now. It shows: ${shown.onGlass}` };
          }
          return {
            ok: false,
            text: `Not shown. Say: ${shown?.say ?? "That screen isn't ready."}`,
          };
        }),
      take_down: ({ what }) =>
        call("take_down", (turn) => {
          const asked = what.trim().toLowerCase();
          const timers = this.timerNames();
          const ofTimers =
            /\btimers?\b/.test(asked) || timers.some((t) => t.name === asked.replace(/^the /, ""));
          if (!ofTimers) {
            return this.takeDown(asked)
              ? done
              : { ok: false, text: "Nothing like that is on the glass. Say so." };
          }
          const every = /\b(?:all|every|both)\b|\btimers\b/.test(asked);
          const name = asked.replace(/\b(?:the|my|a|that|this|timers?)\b/g, "").trim();
          // Its own name first; part of a name only when that means one timer.
          const exact = timers.filter((t) => t.name === name);
          const near = name
            ? timers.filter((t) => t.name.includes(name) || name.includes(t.name))
            : timers;
          const fit = every ? timers : exact.length ? exact : near.length === 1 ? near : [];
          if (fit.length) {
            for (const { id } of fit) this.drop(id);
            return done;
          }
          const names = [...new Set(timers.map((t) => `the ${t.name} one`))];
          turn.correction = names.length
            ? `Which timer do you mean: ${names.join(" or ")}?`
            : "There's no timer running.";
          return { ok: false, text: "No timer was stopped. Add nothing: they are told." };
        }),
      timer: ({ minutes, name }) =>
        call("timer", (turn) => {
          // "Set a timer for" was cut off: any length would be the model's own.
          if (/\b(for|of|to)\s*[.?!,\u2026-]*\s*$/i.test(turn.words)) {
            turn.correction = "For how long?";
            return { ok: false, text: "No timer was started. Add nothing: they are told." };
          }
          if (!(minutes > 0 && minutes <= 1440)) {
            turn.correction = "Sorry, that timer didn't take.";
            return { ok: false, text: "No timer was started. Add nothing: they are told." };
          }
          this.timer(
            name.trim().slice(0, 40) || "Kitchen",
            this.now() + Math.round(minutes * 60_000),
          );
          return done;
        }),
      look_up: ({ topic }) =>
        call("look_up", (turn) => {
          // What it finds is the answer, so the next words are wanted.
          turn.muted = false;
          const found = this.known(topic.trim().toLowerCase(), 4_000);
          return {
            ok: true,
            text: found.length
              ? found.join("\n")
              : "The mirror holds nothing on that. Use hand_to_edmund.",
          };
        }),
      hand_to_edmund: ({ task, topic }) => {
        // A summary of "mail holiday" can look like a request to read mail.
        // Discard the flagged summary AND topic. Only the independently
        // screened original request can go to the full session in this case.
        const words = this.turn?.words ?? "";
        const flagged = needsPrivacy(task) || needsPrivacy(topic ?? "");
        const literal = flagged && hasPublicPhrase(words) && !needsPrivacy(words);
        return call(
          "hand_to_edmund",
          (turn) => {
            this.handOn(turn, literal ? words : task, literal ? "" : topic);
            return { ok: true, text: "He has it and will answer later. Add nothing." };
          },
          flagged && !literal,
        );
      },
    };
  }

  private handOn(turn: Turn, task: string, topic = ""): void {
    turn.handed = true;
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
    });
    this.safely(() => this.card("quick-working", "Working on it", verified || "One moment."));
  }

  private timerNames(): Array<{ id: string; name: string }> {
    return this.deps.store
      .listContent()
      .filter((content) => content.id.startsWith(TIMER_PREFIX))
      .map((content) => ({
        id: content.id,
        name: (content.props as { label: string }).label.toLowerCase(),
      }));
  }

  /** Screens and cards. A timer only goes when it is asked for by name. */
  private takeDown(what: string): boolean {
    const all = /^(?:all|everything|screen|the screen|that|this|it)$/.test(what);
    let took = 0;
    for (const { id } of this.deps.store.listContent()) {
      const ours = id.startsWith("ready:") || id.startsWith("quick-");
      const named = id === `ready:${what}`;
      if (!(named || (all && ours && !id.startsWith(TIMER_PREFIX)))) continue;
      this.safely(() => this.deps.store.removeContent(id, "quick.take_down"));
      took += 1;
    }
    if (all) took += this.deps.store.dismissAnswers("quick.take_down").length;
    return took > 0;
  }

  private hand(task: string, from: Asked, quiet = false): void {
    const id = genId("job");
    this.handed.push({ ...from, id, task, quiet });
    this.deps.handOver(task, id);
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
    if (!from.left) this.atPause(text, from);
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
        if (await this.deps.host.announce(`${opening}${line}`)) return;
      }
      if (stops !== this.stops || this.now() >= until) return;
      this.later(() => void look(), this.deps.pauseEveryMs ?? 500);
    };
    void look();
  }

  private timer(name: string, endsAtMs: number): void {
    const alarm = { id: `${TIMER_PREFIX}${genId("t")}`, name, endsAtMs };
    this.alarms.set(alarm.id, alarm);
    // Armed before anything is drawn: a screen that refuses the card still rings.
    this.arm(alarm);
    this.saveAlarms();
    this.safely(() => this.showTimer(alarm, endsAtMs + RING_FOR_MS + 60_000));
  }

  private showTimer(alarm: Alarm, expiresAtMs: number, detail?: string): void {
    this.deps.store.upsertContent(
      {
        id: alarm.id,
        page: "home",
        zone: "lower_third",
        presentation: "widget",
        component: "timer",
        props: { label: alarm.name, endsAtMs: alarm.endsAtMs, ...(detail ? { detail } : {}) },
        lifespan: "ephemeral",
        priority: 80,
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
    const line = `Your ${alarm.name} timer is done.`;
    let latest = 0;
    while (this.due.has(alarm.id)) {
      if (this.now() >= alarm.endsAtMs + RING_FOR_MS) {
        this.safely(() => this.showTimer(alarm, this.now() + OVERDUE_STAYS_MS, "Overdue"));
        break;
      }
      latest ||= this.now() + (this.deps.host.playingMs?.() ?? 0) + RING_WAITS_MS;
      if ((!this.running && this.deps.host.idle()) || this.now() >= latest) {
        if (await this.deps.host.announce(line)) {
          // Stopped while it played: the stop has already taken it down.
          if (!this.due.has(alarm.id)) return;
          this.safely(() => this.showTimer(alarm, this.now() + HEARD_STAYS_MS));
          break;
        }
        latest = 0;
      }
      await Bun.sleep(this.deps.pauseEveryMs ?? 1_000);
    }
    if (!this.due.delete(alarm.id)) return;
    this.alarms.delete(alarm.id);
    this.saveAlarms();
  }

  /** Forget a timer and take it off the glass. */
  private drop(id: string): void {
    clearTimeout(this.rings.get(id));
    this.rings.delete(id);
    this.due.delete(id);
    if (this.alarms.delete(id)) this.saveAlarms();
    this.safely(() => this.deps.store.removeContent(id, "quick.timer_off"));
  }

  private alarmFile(): string | null {
    const dir = this.deps.config.paths?.data_dir;
    return dir ? join(dir, "mirror", "timers.json") : null;
  }

  private saveAlarms(): void {
    const path = this.alarmFile();
    if (!path) return;
    this.safely(() => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.new`, JSON.stringify([...this.alarms.values()]), { mode: 0o600 });
      renameSync(`${path}.new`, path);
    });
  }

  /** Timers survive a restart, the ones that ran out while it was down too. */
  private rearmTimers(): void {
    const path = this.alarmFile();
    if (!path || !existsSync(path)) return;
    this.safely(() => {
      for (const alarm of JSON.parse(readFileSync(path, "utf8")) as Alarm[]) {
        this.alarms.set(alarm.id, alarm);
        this.arm(alarm);
      }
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
        props: { eyebrow: title.slice(0, 40), text: text.slice(0, 600), tone: "default" },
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
      cards: this.known("", 3_000),
      screens,
      news: this.news.filter((item) => !privateForRoom(item)),
      pending: this.handed.map((t) => t.about.slice(0, 120)),
      memory: memory.filter((item) => !privateForRoom(item)),
    });
    return `[What the mirror knows]\n${notes}\n\n[They said]\n${words}`;
  }

  /** The stored cards as text, those on a topic when one is given. */
  private known(topic: string, room: number): string[] {
    const lines: string[] = [];
    this.safely(() => {
      let left = room;
      for (const content of this.deps.store.listContent()) {
        if (content.id.startsWith("system:clock")) continue;
        const line = `- ${content.component}: ${JSON.stringify(content.props, (key, value) =>
          /url|image|src|data/i.test(key) ? undefined : value,
        )}`;
        if (privateForRoom(line)) continue;
        if (topic && !`${content.id} ${line}`.toLowerCase().includes(topic)) continue;
        const cut = line.slice(0, topic ? 2_000 : 500);
        left -= cut.length;
        if (left < 0) break;
        lines.push(cut);
      }
    });
    return lines;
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
