import type { SessionPipeline } from "../../../src/channels/pipeline.ts";
import type { Config } from "../../../src/config/config.ts";
import { sanitizeInbound } from "../../../src/imessage/sanitize.ts";
import type { InboundMessage } from "../../../src/imessage/types.ts";
import { pipeline as watchPipeline } from "../../../src/security/watch/bus.ts";
import type { SessionKey } from "../../../src/sessions/key.ts";
import { genId } from "../../../src/util/ids.ts";
import { mirrorConfig } from "../config.ts";
import { Acknowledgements, slowTool } from "./acknowledge.ts";
import { Attempt, recordingShape } from "./attempt-log.ts";
import type { MirrorBackgroundJob } from "./background-watch.ts";
import type { MirrorBridge, MirrorCapture, MirrorDelivery } from "./bridge.ts";
import { DeadAir } from "./dead-air.ts";
import { followupVerdict, isClosing } from "./followup.ts";
import { interruption } from "./interruption.ts";
import type { MirrorConversationMessage } from "./protocol.ts";
import { RecordingQueue } from "./recording-queue.ts";
import { spokenForm } from "./reply-stream.ts";
import { askedThings, settle } from "./settle.ts";
import type { SendGate } from "./speech-queue.ts";
import { clearsTheGlass, spokenMirrorCommand } from "./states.ts";
import type { MirrorStore } from "./store.ts";
import { type ReplyChunk, StreamedReply } from "./streamed-reply.ts";
import {
  WAKE_NAMES,
  type WakeVerdict,
  addressesEdmund,
  callsItOff,
  changesIt,
  conversationIntent,
  echoWords,
  isPromise,
  matchesPlayback,
  mentionsInvocation,
  opensWithName,
  saysName,
  saysWait,
  stripInvocation,
  wakeVerdict,
} from "./utterance.ts";
import { householdWords } from "./vocabulary.ts";
import {
  mirrorVoiceKey,
  speakable,
  synthesizeSpeech,
  transcribeLocally,
  transcribeUtterance,
} from "./voice.ts";

type ModelPhase = "thinking" | "working" | "responding";
type TurnOutcome = "tool-only" | "silent" | "error" | "interrupted" | "delivered";
/** A wake not yet resolved. The score is the Pi's detector's, when it has one. */
type Wake = {
  score: number | undefined;
  at: number;
  overSpeech: boolean;
  playing?: string;
  interrupt?: string;
};

/**
 * "Edwin, stop": the name as it is often misheard, in front of something the
 * mirror does by itself. The name comes off; anything else is left as heard.
 */
function commandAfterName(transcript: string): string {
  const match = /^[^a-z0-9]*(?:(?:hey|hay|hi|ok|okay)[\s,]+)?([a-z]+)[.,!?\s]+(.+)$/i.exec(
    transcript,
  );
  if (!match || !WAKE_NAMES.has(match[1]!.toLowerCase())) return transcript;
  const rest = match[2]!.trim();
  const local =
    spokenMirrorCommand(rest) !== null || conversationIntent(rest) !== "message" || isClosing(rest);
  return local ? rest : transcript;
}

/** How long words take to say, slowly, when the audio cannot tell. */
function spokenMs(line: string): number {
  return line.length * 100;
}

/** How long a piece of audio plays: from a WAV's own header, else from the words. */
export function playsForMs(base64: string, line: string): number {
  const head = Buffer.from(base64.slice(0, 64), "base64");
  if (head.length >= 44 && head.toString("latin1", 0, 4) === "RIFF") {
    const bytesPerSecond = head.readUInt32LE(28);
    if (bytesPerSecond > 0) return (((base64.length * 3) / 4 - 44) / bytesPerSecond) * 1000;
  }
  return spokenMs(line);
}

/**
 * Adapts wake/voice and screen delivery to Edmund's shared session pipeline.
 * The Pi owns physical capture/playback; this class owns the conversational
 * generation, interruption policy, and event-driven screen projection.
 */
export class MirrorOrchestrator {
  private readonly config: Config;
  private readonly pipeline: SessionPipeline;
  private readonly bridge: MirrorBridge;
  private readonly store: MirrorStore;
  private readonly sessionKey: SessionKey;
  private readonly interruptModel: (reason: string) => boolean;
  private readonly holdFirstChars: number | undefined;
  private syntheticSequence = 0;
  /** Requests queued for a turn that has not started. */
  private owed = 0;
  /** Words offered to the running turn and not yet known to have reached it. */
  private joining = 0;
  /** Bumped by a stop: nothing offered before it is queued after it. */
  private stops = 0;
  /** The model asked to close while something was unfinished or unsaid. */
  private closeAsked = false;
  /** The last thing said was that the answer was coming. */
  private promised = false;
  /** Who is waiting to hear that a line played. */
  private readonly playWaits = new Map<string, (heard: boolean) => void>();
  private left = false;
  /** The newest answer or line on its way to the speaker. */
  private answering = "";
  /** When the last "stop" landed: speech asked for before it is stale. */
  private stoppedAtMs = 0;
  private screenUp = true;
  /** They said the name and have asked for nothing yet. */
  private calledUnanswered = false;
  /** Speech from a tool that arrived while a wake was being checked. */
  private parked: Array<() => void> = [];
  /** The request in hand: how it came, when, and whether the model used a tool for it. */
  private inHand = { wake: false, at: 0, tools: false };
  private readonly addToTurn: ((words: string) => Promise<boolean>) | undefined;
  /** The quick voice, when it is the one that answers (quick.ts). */
  private brain: {
    ask(words: string, eventId: string): void;
    stop(): void;
    leave?(): void;
  } | null = null;
  private conversationUntil = 0;
  private messages: MirrorConversationMessage[] = [];
  private activeTurnId: string | null = null;
  /** The model's own last reported activity, unclobbered by speech phases. */
  private modelPhase: ModelPhase | null = null;
  /** Plain-language note on the current tool, shown while "working". */
  private modelDetail: string | undefined;
  private ignoredTurns = new Set<string>();
  private deliveryEnabled = false;
  /** The wake whose recording has not arrived: the screen is listening for it. */
  private openWake: Wake | null = null;
  /** Every wake not yet released. While there is one, nothing is said. */
  private readonly wakes = new Set<Wake>();
  private readonly recordings: RecordingQueue;
  /** Counts what calls off something still being done: a close, a lost screen. */
  private calledOff = 0;
  /** When the screen last said that a clip ended. */
  private quietedAt = Number.NEGATIVE_INFINITY;
  /** When a scored wake was last turned away for its words. */
  private wakeDroppedAt = Number.NEGATIVE_INFINITY;
  /** Count answers, not wakes or audio chunks. Two in succession require the name. */
  private overlapAnswers = 0;
  /** A reply gets one replay, even if it spans several audio clips. */
  private replayedAnswer?: string;
  private replayMs = 0;
  private overlapAttempt: Attempt | null = null;
  private get nameOnly(): boolean {
    return this.overlapAnswers >= 2;
  }
  /** A request heard whose answer has not reached the speaker: one waiting look. */
  private unspoken = false;
  private asked = { words: "", until: 0 };
  /** The running turn has been heard from, so it never looks like waiting again. */
  private speechStarted = false;
  private currentPhase: ModelPhase = "thinking";
  private speechGeneration = 0;
  /** Audio on its way to the screen, not yet known to be playing. */
  private readonly sending = new Set<string>();
  /** speak() calls past their gates but not yet owned by pendingAudio. */
  private speechInFlight = 0;
  private pendingAudio = new Map<
    string,
    {
      messageId: string;
      text: string;
      /** For streams, text is the cumulative caption. Only this chunk is audible. */
      line?: string;
      generation: number;
      /** A sentence of a streaming reply, or the "one second" line. */
      kind?: "stream" | "aside";
      attempt?: Attempt | null;
    }
  >();
  /** The reply being said as it is written, and the one it replaced. */
  private reply: StreamedReply | null = null;
  private previousReply: StreamedReply | null = null;
  private readonly acks: Acknowledgements<Awaited<ReturnType<typeof synthesizeSpeech>>>;
  private readonly deadAir: DeadAir;
  /** A request is in the model's hands and nothing of the answer is out yet. */
  private awaitingReply = false;
  private showingWait = false;
  /** The request being answered now, for its one log line. */
  private attempt: Attempt | null = null;
  private unsureScore: number | undefined;
  private unsureDropped = 0;
  private followupRetried = false;
  private askedQuestion = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private projectionPhase: "idle" | "listening" | "thinking" | "working" | "responding" = "idle";
  private projectionDirty = false;
  private projectionInFlight = false;
  /**
   * Sub-agents this session spawned that have not settled.
   *
   * They are spawned from inside an MCP subprocess rather than the daemon, so
   * nothing here observes them being created — `onBackgroundWork` reconciles
   * this set from the agents table on a timer.
   */
  private backgroundJobs = new Set<string>();
  /** Jobs that were live when the user explicitly dismissed the dock. They
   *  stop holding the glass open, but are still tracked so a LATER job is not
   *  pre-dismissed by an id it happens to reuse. */
  private dismissedJobs = new Set<string>();
  /** When the current run of background work began. 0 when there is none. */
  private backgroundSince = 0;
  /** True while the dock is being held open purely by background work. */
  private holdingForBackground = false;
  /** Whether the roster widget is currently on the glass, so it is removed
   *  once and not on every idle tick. */
  private rosterShown = false;
  private readonly voice: {
    transcribe: typeof transcribeUtterance;
    synthesize: typeof synthesizeSpeech;
    transcribeLocal: typeof transcribeLocally;
  };

  private static readonly NOTICE_MS = 4_500;
  /** How long a recording has to be transcribed, from when it arrives. */
  private static readonly HEAR_DEADLINE_MS = 15_000;
  private static readonly WAKE_REPEAT_MS = 10_000;
  /** The room still holds the mirror's voice this long after a clip ends. */
  private static readonly OWN_VOICE_TAIL_MS = 1_000;
  /** Utterances handed to the screen at once; its queue holds only eight. */
  private static readonly MAX_PLAYING = 3;
  private static readonly CONVERSATION_WINDOW_MS = 10 * 60_000;
  private static readonly SPEECH_EXTEND_MS = 5 * 60_000;
  /**
   * How far ahead background work keeps the volley attached.
   *
   * Re-applied on every reconcile tick while a job runs, so the real hold is
   * "until the job settles, plus this". The tail is what matters: the result
   * arrives as a wake-up turn a couple of seconds after the last agent exits,
   * and it must land inside an OPEN volley or it is silently painted on the
   * glass instead of spoken — which is exactly the failure this fixes.
   */
  private static readonly BACKGROUND_HOLD_MS = 90_000;
  /** Ceiling on holding the dock for one run of background work. A wedged
   *  agent must not own the glass indefinitely; the store's own zombie reaper
   *  works on a similar horizon. */
  private static readonly BACKGROUND_MAX_MS = 30 * 60_000;
  private static readonly ROSTER_ID = "system:agents";
  /** Short on purpose: the roster is re-upserted on every reconcile tick, so
   *  this only ever fires when the thing writing it has stopped. A status
   *  display that outlives what it reports is worse than none. */
  private static readonly ROSTER_TTL_MS = 20_000;
  /** How long spoken text stays comparable for echo rejection. */
  private static readonly ECHO_MEMORY_MS = 20_000;
  /** Fraction of an utterance's words that must be ours before we call it echo. */
  private static readonly ECHO_OVERLAP = 0.6;
  /** Allow for the last sound on its way back to the mic. */
  private static readonly ECHO_TAIL_MS = 300;
  private static readonly REPORT_GRACE_MS = 5_000;
  /** How long after a line a recording of it can still be arriving. */
  private static readonly RUN_REACH_MS = 5_000;
  private static readonly ECHO_MIN_WORDS = 4;
  private recentSpeech: Array<{ words: Set<string>; at: number }> = [];
  private lastSaid = { text: "", at: 0 };
  private playedBy = 0;

  private playingLine(): string | undefined {
    const first = this.pendingAudio.values().next().value;
    return first?.line ?? first?.text;
  }

  constructor(opts: {
    config: Config;
    pipeline: SessionPipeline;
    bridge: MirrorBridge;
    store: MirrorStore;
    interruptModel?: (reason: string) => boolean;
    /** Show more of what they said to the turn that is running; true once it has it. */
    addToTurn?: (words: string) => Promise<boolean>;
    voice?: {
      transcribe?: typeof transcribeUtterance;
      synthesize?: typeof synthesizeSpeech;
      transcribeLocal?: typeof transcribeLocally;
    };
    /** How long silence is left before the "one second" line. */
    ackAfterMs?: number;
    /** Text after the first sentence before it is said early. */
    holdFirstChars?: number;
    hearDeadlineMs?: number;
  }) {
    this.holdFirstChars = opts.holdFirstChars;
    this.recordings = new RecordingQueue(
      opts.hearDeadlineMs ?? MirrorOrchestrator.HEAR_DEADLINE_MS,
    );
    this.config = opts.config;
    this.pipeline = opts.pipeline;
    this.bridge = opts.bridge;
    this.store = opts.store;
    this.sessionKey = mirrorConfig(opts.config).session_key as SessionKey;
    this.interruptModel = opts.interruptModel ?? (() => false);
    this.addToTurn = opts.addToTurn;
    this.voice = {
      transcribe: opts.voice?.transcribe ?? transcribeUtterance,
      synthesize: opts.voice?.synthesize ?? synthesizeSpeech,
      transcribeLocal: opts.voice?.transcribeLocal ?? transcribeLocally,
    };
    this.acks = new Acknowledgements(
      (text) => this.voice.synthesize(text, this.config),
      () => mirrorVoiceKey(this.config),
    );
    this.deadAir = new DeadAir(
      {
        busy: () =>
          !this.awaitingReply ||
          this.held ||
          !this.deliveryEnabled ||
          this.speechInFlight > 0 ||
          this.replyInFlight(),
        writing: () => this.reply?.writing ?? false,
        fill: () => void this.fillDeadAir(),
      },
      opts.ackAfterMs,
    );
  }

  /** Answer with the quick voice instead of the full session. */
  useBrain(brain: {
    ask(words: string, eventId: string): void;
    stop(): void;
    leave?(): void;
  }): void {
    this.brain = brain;
  }

  /** Nothing is being asked, answered or said. */
  idle(): boolean {
    return !this.held && !this.awaitingReply && this.activeTurnId === null && this.speechSettled();
  }

  /** Asked for before a stop, and only now getting here. */
  calledOffSince(askedAtMs: number): boolean {
    return askedAtMs <= this.stoppedAtMs;
  }

  /** What was last said was that an answer is coming, and someone is on it. */
  promiseKept(): void {
    this.promised = false;
  }

  /**
   * Say something nobody just asked for: a timer, a handed-over result. True
   * once the screen says it played; anything that cut it off makes it false.
   */
  async announce(line: string): Promise<boolean> {
    this.clearNotice();
    this.deliveryEnabled = true;
    this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
    const requestId = genId("mirror_audio");
    const played = new Promise<boolean>((resolve) => {
      let patience: ReturnType<typeof setTimeout>;
      const done = (heard: boolean) => {
        clearTimeout(patience);
        this.playWaits.delete(requestId);
        resolve(heard);
      };
      const waitFor = (ms: number) => {
        patience = setTimeout(() => {
          // Once it is with the screen, expectReport times it by its audio.
          if (this.pendingAudio.has(requestId)) waitFor(MirrorOrchestrator.REPORT_GRACE_MS);
          else done(false);
        }, ms);
        patience.unref?.();
      };
      waitFor(spokenMs(line) + MirrorOrchestrator.REPORT_GRACE_MS);
      this.playWaits.set(requestId, done);
    });
    const sent = await this.speak(line, "reply", requestId, genId("assistant"));
    if (!sent.delivered || sent.error) this.playWaits.get(requestId)?.(false);
    return played;
  }

  /** They ended the conversation themselves: what arrives now stays silent. */
  sentAway(): boolean {
    return this.left;
  }

  /** Get the waiting lines ready, at start and again after a reply. */
  prepare(): void {
    void this.acks.prepare(() => !this.held && !this.awaitingReply && this.activeTurnId === null);
  }

  onWake(detection?: { score?: number; label?: string; unsure?: boolean }): void {
    // An unsure wake changes nothing until its recording proves itself.
    if (detection?.unsure) {
      this.unsureScore = detection.score;
      return;
    }
    this.clearNotice();
    // A score means a real wake model decided this, and how sure it was. Its
    // absence means the Vosk grammar fallback fired, which cannot produce one
    // — so that is the case, and the only case, that still needs the
    // transcript re-read downstream.
    const at = Date.now();
    const wake = {
      score: detection?.score,
      at,
      playing: this.playingLine(),
      interrupt:
        detection?.label === "interrupt"
          ? (this.pendingAudio.values().next().value?.messageId ?? "")
          : undefined,
      overSpeech:
        this.pendingAudio.size > 0 || at - this.quietedAt <= MirrorOrchestrator.OWN_VOICE_TAIL_MS,
    };
    // Woken again before anything was uploaded: it is one recording. The new
    // one holds first, so letting the old one go resumes nothing.
    this.wakes.add(wake);
    if (this.openWake) this.release(this.openWake, "go_on");
    this.openWake = wake;
    console.log(
      `[mirror] wake${
        detection?.score === undefined
          ? " (unscored detector)"
          : ` ${detection.label ?? "?"} score=${detection.score.toFixed(3)}`
      }`,
    );
    const continuing = this.conversationOpen() || this.activeTurnId !== null;
    if (!continuing) this.messages = [];
    // Speech is held rather than thrown away: most wakes raised mid-reply are
    // false, and a real request cancels it when it arrives.
    // The browser pauses an interruption and lowers ordinary wakes. The
    // recording decides which of them gets the rest of the answer.
  }

  onListenTimeout(capture?: { unsure?: boolean; followup?: boolean }): void {
    if (capture?.unsure) {
      this.dropUnsure("no_speech", this.newAttempt("unsure", this.unsureScore));
      return;
    }
    // A follow-up window running out says nothing about a newer wake.
    if (capture?.followup && this.openWake) return;
    const wake = this.openWake;
    if (wake?.interrupt) {
      this.finishInterruption(wake, this.newAttempt("wake", wake.score), "resume");
      return;
    }
    if (wake) {
      this.newAttempt("wake", wake.score).end("not_caught", "no_speech");
    }
    this.release(wake, "go_on");
    this.carryOn();
    // Woken and nothing said: the glass says so instead of just going back.
    const unanswered = wake !== null ? !capture?.followup : this.calledUnanswered;
    this.calledUnanswered = false;
    if (unanswered && !this.held && !this.unfinished()) this.showNotice("Didn't catch that.");
  }

  /** Nothing new was asked: back to whatever was going on. */
  private carryOn(): void {
    if (this.held) return;
    if (this.replyInFlight() || this.speechInFlight > 0) {
      this.deliveryEnabled = true;
      this.queueProjection("responding");
      return;
    }
    const running = this.activeTurnId !== null && !this.isIgnored(this.activeTurnId);
    if ((running || this.awaitingReply) && this.conversationOpen()) {
      this.deliveryEnabled = true;
      this.queueProjection(this.currentPhase);
      return;
    }
    // A delegated job outlives the volley that started it. Folding on the
    // follow-up timeout is what used to erase a running job from the glass
    // the moment he stopped talking.
    if (this.backgroundActive()) {
      this.holdForBackground();
      return;
    }
    this.endConversation();
    this.queueProjection("idle");
  }

  /**
   * Reconcile the sub-agents this session is still waiting on.
   *
   * Called on a timer with the authoritative id list from the agents table, so
   * it must be idempotent — the same ids arriving again change nothing. It is
   * also the only thing that folds a dock left open by background work, so the
   * fold condition is re-tested every tick rather than fired once on an edge.
   */
  onBackgroundWork(jobs: readonly MirrorBackgroundJob[]): void {
    this.syncAgentRoster(jobs);
    const live = new Set(jobs.map((job) => job.id));
    // A dismissal only ever covered the jobs that existed at the time. Once
    // one settles, drop it so the set cannot grow without bound.
    for (const id of [...this.dismissedJobs]) {
      if (!live.has(id)) this.dismissedJobs.delete(id);
    }
    this.backgroundJobs = live;
    if (this.waitingJobCount() === 0) this.backgroundSince = 0;
    else if (this.backgroundSince === 0) this.backgroundSince = Date.now();

    // Anything with a real claim on the dock takes precedence: a live turn is
    // already projecting its own phase, and speech in flight owns the floor.
    const free = this.activeTurnId === null && this.speechSettled() && !this.held;
    if (this.backgroundActive()) {
      if (free) this.holdForBackground();
      return;
    }
    this.holdingForBackground = false;
    // No work, nothing talking, and the volley has lapsed — fold. Checked on
    // every tick because the hold has no other timer behind it: without this
    // the dock would sit open forever after a job that produced no wake-up.
    // A one-line notice has its own timer; this tick must not cut it short.
    const lapsed = Date.now() >= this.conversationUntil && this.noticeTimer === null;
    if (free && this.projectionPhase !== "idle" && lapsed) {
      this.endConversation();
      this.queueProjection("idle");
    }
  }

  onAudioDone(
    error: boolean,
    requestId: string,
    detail?: string,
    playback?: { queuedMs?: number; playedMs?: number },
  ): void {
    this.quietedAt = Date.now();
    const pending = this.pendingAudio.get(requestId);
    // One cut off is no longer pending, or belongs to an older generation.
    this.playWaits.get(requestId)?.(!error && pending?.generation === this.speechGeneration);
    if (!pending) return;
    this.pendingAudio.delete(requestId);
    this.lastSaid = { text: pending.line ?? pending.text, at: Date.now() };
    if (playback?.playedMs !== undefined && pending.kind !== "aside") {
      pending.attempt?.mark("play_start", Date.now() - playback.playedMs);
      pending.attempt?.latest("play_end");
    }
    if (pending.generation !== this.speechGeneration || this.held) return;

    if (error) {
      console.warn(
        `[mirror] audio ended with error: ${(detail ?? "playback error").slice(0, 120)}`,
      );
    }
    this.pokeReplies();
    if (pending.kind === "aside") {
      if (this.replyInFlight() || this.speechInFlight > 0) return;
      if (this.activeTurnId !== null || this.awaitingReply) {
        this.currentPhase = this.modelPhase ?? "thinking";
        this.queueProjection(this.currentPhase);
      } else void this.settleAfterResponse();
      return;
    }
    if (pending.kind === "stream") {
      this.setAssistantText(pending.messageId, pending.text, false);
      // Between sentences the glass stays as it is.
      if (this.replyInFlight()) return;
      if (this.activeTurnId !== null) {
        if (this.modelPhase === "working") {
          this.currentPhase = "working";
          this.queueProjection("working");
        }
        return;
      }
      this.finalizeReply();
      this.queueProjection("responding");
      if (this.speechSettled()) void this.settleAfterResponse();
      return;
    }
    this.finishAssistantMessage(pending.messageId, pending.text);
    // A turn still in flight means this was INTERIM speech — the model said
    // something like "give me a second" through speak_on_mirror and is still
    // working. Settling here would hand the floor back and show "Listening"
    // while the real answer is still being produced, which reads as the mirror
    // having given up. Go back to what the model is actually doing instead;
    // the turn's own completion is what ends the volley.
    if (this.activeTurnId !== null) {
      const phase = this.modelPhase ?? "working";
      this.currentPhase = phase;
      this.queueProjection(phase);
      return;
    }
    this.queueProjection("responding");
    if (this.speechSettled()) void this.settleAfterResponse();
  }

  /** A new connection to the Pi: nothing from before it is still wanted. */
  onConnect(): void {
    this.startOver();
  }

  private startOver(): void {
    this.calledOff += 1;
    this.recordings.clear();
    for (const wake of [...this.wakes]) this.release(wake, "cancel");
  }

  /** A wake the mirror cannot follow up is worse than none: say so on the glass. */
  onMic(present: boolean, detail = ""): void {
    console.warn(`[mirror] microphone ${present ? "back" : `missing ${detail}`.trim()}`);
    if (!present) {
      this.showNotice("Can't hear. Check the mic.", 10 * 60_000);
      return;
    }
    if (!this.noticeTimer) return;
    this.clearNotice();
    this.messages = [];
    this.queueProjection("idle");
  }

  onScreenStatus(connected: boolean): void {
    this.screenUp = connected;
    if (connected) return;
    // An answer half made would be lost: it waits on the glass for the screen.
    const lost = this.speechInFlight > 0 || this.replyInFlight();
    if (lost && this.answering) void this.renderPassiveReply(this.answering, 180);
    this.startOver();
    this.attempt?.end("failed", "screen_offline");
    this.pendingAudio.clear();
    this.endConversation();
    this.queueProjection("idle");
  }

  /** A completed display change or dismissal needs no spoken fallback. */
  answeredQuietly(turnId: string, reason: "glass" | "dismiss"): void {
    if (this.activeTurnId !== turnId || this.isIgnored(turnId)) return;
    this.deadAir.cancel();
    this.unspoken = false;
    this.askedQuestion = false;
    this.promised = false;
    this.attempt?.set("reply", reason);
    if (reason === "dismiss") this.closeConversation("dismissed");
  }

  onTurnStarted(turnId: string): void {
    // The same turn run again with more to answer: what it wrote is replaced.
    if (this.reply?.turnId === turnId) this.reply.toolStarted();
    this.attempt?.mark("model_start");
    // A turn takes everything queued for it.
    this.owed = 0;
    if (this.activeTurnId !== turnId) this.speechStarted = false;
    this.activeTurnId = turnId;
    this.currentPhase = "thinking";
    this.modelPhase = "thinking";
    this.modelDetail = undefined;
    if (this.conversationOpen() && !this.held) {
      this.deliveryEnabled = true;
    }
  }

  onModelPhase(turnId: string, phase: ModelPhase, detail?: string): void {
    if (phase === "working" && this.reply?.turnId === turnId) {
      if (detail === "closing") this.reply.keep();
      else this.reply.toolStarted();
    }
    if (phase === "working" && turnId === this.activeTurnId) this.inHand.tools = true;
    if (!this.acceptsTurn(turnId)) return;
    this.currentPhase = phase;
    // Remembered separately from currentPhase, which speaking overwrites with
    // "responding". When interim speech finishes mid-turn we need to go back to
    // what the MODEL is actually doing, not to what the speaker was doing.
    this.modelPhase = phase;
    // Only "working" carries a detail. Thinking and responding are already
    // self-explanatory on the glass, and a stale tool label under them would
    // describe something the model has already moved on from.
    this.modelDetail = phase === "working" ? detail : undefined;
    this.queueProjection(phase);
    if (phase === "working") this.deadAir.tool(slowTool(detail));
  }

  onModelTextDelta(turnId: string, delta: string, complete = false): void {
    if (!delta || turnId !== this.activeTurnId || this.isIgnored(turnId)) return;
    if (!this.conversationOpen() || !(this.deliveryEnabled || this.held)) return;
    const reply = this.replyFor(turnId);
    reply.push(delta);
    if (complete) reply.keep();
    // The text reaches the glass with its audio, never ahead of the voice; the
    // delta only says which phase this is.
    if (this.held || this.currentPhase === "responding") return;
    this.currentPhase = "responding";
    this.queueProjection("responding");
  }

  /**
   * The model's Close(). It folds the screen, and never takes anything with it:
   * while something asked for is unfinished or unsaid, it waits until that is
   * out (see settleAfterResponse).
   */
  closeConversation(reason = "model requested Close()"): void {
    // A long job does not hold the glass open: its result still arrives.
    if (this.unfinished({ jobs: false })) {
      console.log(`[mirror] close waits for what is unfinished (${reason.slice(0, 120)})`);
      this.closeAsked = true;
      return;
    }
    console.log(`[mirror] conversation closed (${reason.slice(0, 120)})`);
    this.fold();
  }

  private fold(): void {
    this.left = true;
    this.calledOff += 1;
    this.attempt?.end(this.attempt.has("first_sound") ? "answered" : "cancelled", "closed");
    this.dismissBackgroundWork();
    this.endConversation();
    this.queueProjection("idle");
  }

  /** Something asked for is still being worked on, or not yet said. */
  private unfinished({ jobs = true } = {}): boolean {
    return (
      (this.activeTurnId !== null && !this.isIgnored(this.activeTurnId)) ||
      this.awaitingReply ||
      this.owed + this.joining > 0 ||
      !this.speechSettled() ||
      this.parked.length > 0 ||
      (jobs && this.backgroundActive())
    );
  }

  async onTurnSettled(turnId: string, outcome: TurnOutcome): Promise<void> {
    if (this.activeTurnId === turnId) {
      this.activeTurnId = null;
      this.modelPhase = null;
      this.modelDetail = undefined;
    }
    const ignored = this.ignoredTurns.delete(turnId);
    if (ignored) return;
    this.deadAir.cancel();
    // More of the request is still on its way to a turn.
    const more = this.owed + this.joining > 0;
    this.awaitingReply = more;
    this.showingWait = false;
    const unheard = this.unspoken && !more;
    if (outcome !== "delivered" && !more) this.unspoken = false;
    // A reply that was never delivered has nothing more to say.
    if (outcome !== "delivered" && this.reply?.turnId === turnId) {
      this.reply.cancel();
      this.reply = null;
    }
    // Half an answer from a turn that broke is not finished by saying more of it.
    if (outcome === "error" || outcome === "interrupted") {
      if (this.speechInFlight + this.pendingAudio.size > 0) this.dropped(`turn ${outcome}`);
      this.speechGeneration += 1;
      this.pendingAudio.clear();
    }
    if (outcome === "error") this.attempt?.end("failed", "model");
    if (outcome === "interrupted") this.attempt?.end("cancelled", "interrupted");
    if (more) return;
    const nothingSaid = outcome !== "delivered" && unheard && this.speechSettled();
    // Words alone never make one: work has to have been under way as well.
    const broken =
      this.promised && this.inHand.tools && !this.backgroundActive() && !this.answerOnGlass();
    this.promised = false;
    // A stop is never one of these: that turn is ignored above.
    if (outcome === "error" || outcome === "interrupted") {
      if (!unheard && !(this.deliveryEnabled && this.conversationOpen())) return;
      return this.giveUp(
        outcome === "error"
          ? "Sorry, that didn't work."
          : "Sorry, I got cut off before I finished that.",
      );
    }
    if (broken) {
      return this.giveUp("Sorry, I didn't get that finished. Ask me again if you need it.");
    }
    if (nothingSaid) {
      if (this.answerOnGlass()) return this.giveUp("It's on the screen.");
      if (this.backgroundActive()) {
        return this.giveUp("I'm still working on that. I'll tell you when it's done.");
      }
      if (this.inHand.tools) {
        return this.giveUp("I'm not sure that got done. Ask me again if you need it.");
      }
      // A follow-up the model left alone was probably not for it.
      if (this.inHand.wake) return this.giveUp("Sorry, I didn't get an answer for that.");
    }
    if (this.held || !this.deliveryEnabled || !this.conversationOpen()) return;
    if (outcome !== "delivered") this.attempt?.set("reply", outcome);
    if (this.speechSettled()) await this.settleAfterResponse();
  }

  /** How much longer what is on the screen's speaker has to play. */
  playingMs(): number {
    return this.pendingAudio.size ? Math.max(0, this.playedBy - Date.now()) : 0;
  }

  /**
   * A report that never comes must not leave the mirror thinking it still
   * talks, or hold a ring back: it gets the line's length and a little over.
   */
  private expectReport(requestId: string, ms: number): void {
    const now = Date.now();
    // Lines queue behind one another on the screen.
    this.playedBy = (this.pendingAudio.size ? Math.max(this.playedBy, now) : now) + ms;
    let replayMs = this.replayMs;
    const check = (wait: number) => {
      setTimeout(() => {
        if (!this.pendingAudio.has(requestId)) return;
        // Paused under a wake, it has not had its time.
        if (this.held) check(MirrorOrchestrator.REPORT_GRACE_MS);
        else if (this.replayMs > replayMs) {
          // The browser went back to the start of the interrupted clip.
          const extra = this.replayMs - replayMs;
          replayMs = this.replayMs;
          check(extra);
        } else this.onAudioDone(true, requestId, "no playback report");
      }, wait).unref?.();
    };
    check(this.playedBy - now + MirrorOrchestrator.REPORT_GRACE_MS);
  }

  /** Whether this request put something on the glass. */
  private answerOnGlass(): boolean {
    try {
      return askedThings(this.store).some((c) => c.updatedAtMs >= this.inHand.at);
    } catch {
      return false;
    }
  }

  /** Never end a request in silence: say it, and show it. */
  private async giveUp(line: string): Promise<void> {
    this.inHand = { wake: false, at: 0, tools: false };
    // They have left the conversation: the glass is the only place left.
    if (!this.deliveryEnabled || !this.conversationOpen()) {
      if (this.screenUp) this.showNotice(line);
      return;
    }
    await this.speak(line, "reply", genId("mirror_audio"), genId("assistant"));
  }

  async onUtterance(
    wavBase64: string,
    eventId: string,
    capture: MirrorCapture = {},
  ): Promise<void> {
    if (!this.recordings.admit(eventId)) return;
    if (capture.unsure) return this.onUnsure(wavBase64, eventId, capture);
    // A reconnect can separate the recording from its wake. Never send an
    // orphaned interruption through the ordinary hosted fallback.
    const wake = this.openWake;
    const local = wake?.interrupt !== undefined;
    const overlap = ["interrupt", "overlap", "called", "sustained", "continued"];
    if (!local && overlap.includes(capture.closed ?? "")) return;
    this.openWake = null;
    const attempt = this.newAttempt(wake ? "wake" : "followup", wake?.score, wavBase64, capture);
    this.clearNotice();
    // Whether Edmund still had audio outstanding when this arrived decides how
    // much proof we demand that a person really spoke — see requiresInvocation
    // below. Captured before transcription, which takes long enough for the
    // reply to finish on its own.
    const heardWhileSpeaking = this.pendingAudio.size > 0;
    const began = Date.now();
    // Whether they were still talking while it played, or just after.
    const byItsVoice =
      heardWhileSpeaking ||
      began - (capture.quietMs ?? 0) - this.quietedAt <= MirrorOrchestrator.ECHO_TAIL_MS;
    // Playback can finish between the wake and its upload. Never compare
    // with queued sentences the room hasn't heard yet.
    const beingSaid =
      wake?.playing ??
      this.playingLine() ??
      (byItsVoice && began - this.lastSaid.at < MirrorOrchestrator.RUN_REACH_MS
        ? this.lastSaid.text
        : null);
    const transcribe = local ? this.voice.transcribeLocal : this.voice.transcribe;
    const transcript = transcribe(wavBase64, this.config).catch((err) => {
      console.error(`[mirror] transcription failed: ${safeError(err)}`);
      return null;
    });
    await this.recordings.add(
      transcript,
      async (heard) => {
        attempt.set("stt", `${Date.now() - began}ms`);
        try {
          if (local && wake) {
            // A long interruption with no words deserves one more clear window.
            // Keep the same wake so the extra recording also stays local.
            if (
              wake.interrupt &&
              this.replayedAnswer !== wake.interrupt &&
              capture.closed === "sustained" &&
              !heard?.trim() &&
              !this.openWake
            ) {
              const next = await this.bridge.requestFollowup();
              if (next.delivered && this.wakes.has(wake) && !this.openWake) {
                this.openWake = wake;
                attempt.end("not_caught", "no_speech");
                return;
              }
            }
            const action = interruption(heard ?? "", beingSaid ?? "", capture.closed);
            if (action !== "answer" || !wake.interrupt) {
              return this.finishInterruption(wake, attempt, action);
            }
          }
          if (heard === null) this.notCaught(attempt, wake);
          else {
            await this.act(heard, eventId, attempt, heardWhileSpeaking, wake, beingSaid);
          }
        } finally {
          // Whatever went wrong, a wake never goes on holding speech.
          if (wake && wake !== this.openWake && this.wakes.has(wake)) this.release(wake, "go_on");
        }
      },
      () => attempt.end("cancelled", "disconnected"),
    );
  }

  private finishInterruption(
    wake: Wake,
    attempt: Attempt,
    action: ReturnType<typeof interruption>,
  ): void {
    if (!wake.interrupt || (action === "resume" && this.replayedAnswer !== wake.interrupt)) {
      this.replayedAnswer = wake.interrupt;
      this.replayMs += Date.now() - wake.at + spokenMs(wake.playing ?? "");
      attempt.end("not_for_me", "interruption");
      this.release(wake, "go_on");
      this.restoreProjectionAfterNonTurn();
      return;
    }
    // A second interruption of the same answer ends it even with no words.
    attempt.end("cancelled", "interruption");
    this.release(wake, "cancel", "user interrupted");
    if (action === "resume") this.ignoreActiveTurn();
    else this.cancelWork("mirror user interrupted");
    if (action === "listen") {
      this.heardName();
      this.calledUnanswered = true;
      this.deliveryEnabled = true;
      this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
      void this.settleAfterResponse();
    } else {
      this.fold();
    }
  }

  private notCaught(attempt: Attempt, wake: Wake | null): void {
    attempt.end("failed", "transcription");
    this.release(wake, "go_on");
    if (this.nameOnly) {
      this.carryOn();
      return;
    }
    // They are already saying it again.
    if (this.held) return;
    this.deliveryEnabled = true;
    this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
    const noticeId = genId("assistant");
    const notice = "I didn't catch that. Please try again.";
    this.appendMessage({ id: noticeId, role: "assistant", text: notice, final: true });
    this.queueProjection("responding");
    // Not awaited: the next recording must not wait for this to be made.
    void this.speak(notice, "reply", genId("mirror_audio"), noticeId);
  }

  /**
   * The only way a wake stops holding speech, whether its recording was acted
   * on, could not be heard, ran out of time or was thrown away. The reply it
   * held either goes on, once no other wake holds it, or is cancelled.
   */
  private release(wake: Wake | null, reply: "go_on" | "cancel", why = "user interjected"): void {
    if (wake) this.wakes.delete(wake);
    if (this.openWake === wake) this.openWake = null;
    if (reply === "cancel") {
      this.cancelReplies(why);
      // Ducked audio should go rather than come back.
      if (this.pendingAudio.size + this.sending.size > 0) {
        this.dropped(`${why}, audio stopped`);
        this.pendingAudio.clear();
        this.sending.clear();
        void this.bridge.stopAudio(why);
      }
      this.speechGeneration += 1;
    } else if (!this.held) {
      // This also closes the screen's capture, so never under a newer wake.
      void this.bridge.resumeAudio();
      this.pokeReplies();
      for (const say of this.parked.splice(0)) say();
    }
  }

  private get held(): boolean {
    return this.wakes.size > 0;
  }

  /**
   * A recording from a wake the screen was not sure about. Nothing shows on the
   * glass unless it turns out to open with the name, and it never leaves this
   * Mac to be transcribed.
   */
  private async onUnsure(
    wavBase64: string,
    eventId: string,
    capture: MirrorCapture,
  ): Promise<void> {
    const attempt = this.newAttempt("unsure", this.unsureScore, wavBase64, capture);
    this.unsureScore = undefined;
    if (!mirrorConfig(this.config).unsure_wakes) return this.dropUnsure("off", attempt);
    const began = Date.now();
    const transcript = this.voice.transcribeLocal(wavBase64, this.config).catch((err) => {
      console.warn(`[mirror] local transcription failed: ${safeError(err)}`);
      return null;
    });
    await this.recordings.add(
      transcript,
      async (heard) => {
        attempt.set("stt", `${Date.now() - began}ms`);
        if (heard === null) return this.dropUnsure("no_local_speech", attempt);
        if (!opensWithName(heard)) return this.dropUnsure("no_name", attempt);
        this.clearNotice();
        if (stripInvocation(heard)) {
          const wake = { score: 1, at: Date.now(), overSpeech: false };
          await this.act(heard, eventId, attempt, this.pendingAudio.size > 0, wake);
          return;
        }
        // Only the name: listen for the rest.
        this.heardName();
        attempt.end("not_caught", "name_only");
        this.deliveryEnabled = true;
        this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
        if (this.speechSettled()) await this.settleAfterResponse();
      },
      () => attempt.end("cancelled", "disconnected"),
    );
  }

  private dropUnsure(why: string, attempt: Attempt): void {
    this.unsureDropped += 1;
    attempt.set("unsure_dropped_total", this.unsureDropped);
    attempt.end("unsure_dropped", why);
  }

  private newAttempt(
    from: "wake" | "followup" | "unsure",
    score: number | undefined,
    wavBase64?: string,
    capture: MirrorCapture = {},
  ): Attempt {
    const attempt = new Attempt((line) => console.log(line));
    attempt.set("from", from);
    if (from !== "followup") attempt.set("wake", score?.toFixed(2) ?? "unscored");
    if (wavBase64 === undefined) return attempt;
    attempt.arrived();
    const shape = recordingShape(wavBase64);
    if (shape) attempt.set("capture", `${shape.seconds.toFixed(1)}s`);
    const quietMs = capture.quietMs ?? shape?.quietMs;
    if (quietMs !== undefined) attempt.set("speech_ended", `${quietMs}ms_before_upload`);
    // A screen that says nothing about it leaves only the audio to go by.
    const guess = !shape
      ? "unknown"
      : shape.seconds >= 14.5
        ? "limit?"
        : shape.quietMs >= 500
          ? "silence?"
          : "unknown";
    attempt.set("closed", capture.closed ?? guess);
    const upload = capture.atMs === undefined ? -1 : Date.now() - capture.atMs;
    if (upload >= 0 && upload < 60_000) attempt.set("upload", `${upload}ms`);
    return attempt;
  }

  private heardName(): void {
    this.overlapAnswers = 0;
    this.overlapAttempt = null;
  }

  private async act(
    heard: string,
    eventId: string,
    attempt: Attempt,
    heardWhileSpeaking: boolean,
    wake: Wake | null,
    /** What was being said, when they spoke while it played or just after. */
    ownWords: string | null = null,
  ): Promise<void> {
    let transcript = heard;
    const spoken = transcript;
    const wakePath = wake !== null;

    // The wake capture carries 2.5s of pre-roll, so the wake word is inside the
    // words being judged here. Follow-ups never repeat a name and skip this.
    //
    // With no score the Pi's grammar fallback fired, which lands room noise on
    // "edmund", so the words must address him. A score comes from the trained
    // wake model, but that also fires on ordinary talk, so the words still
    // decide what happens: see wakeVerdict.
    const score = wake?.score;
    const trusted = score !== undefined;
    const named = saysName(spoken);
    if (named) this.heardName();
    // The brake never stops the second answer or prevents the person
    // silencing it. Neither a follow-up nor a repeat wake can bypass it.
    if (
      this.nameOnly &&
      !wake?.interrupt &&
      !(heardWhileSpeaking && (conversationIntent(spoken) === "stop" || saysWait(spoken)))
    ) {
      console.log(`[mirror] wake ignored by rule=name_only (${eventId})`);
      attempt.end("not_for_me", "name_only");
      this.release(wake, "go_on");
      return this.carryOn();
    }
    let verdict = wake && !wake.interrupt && !named ? this.judgeWake(spoken, wake) : "answer";
    const overVoice = !named && ownWords !== null;
    if (wake && trusted && overVoice && /[a-z0-9]/i.test(spoken) && verdict !== "listen") {
      if (matchesPlayback(spoken, ownWords)) {
        console.log(`[mirror] wake ignored by rule=own_voice (${eventId})`);
        attempt.end("not_for_me", "self_echo");
        this.release(wake, "go_on");
        this.restoreProjectionAfterNonTurn();
        return;
      }
      // "echo" stays: its own "And you can ..." is known by its opening.
      if (verdict === "drop" || verdict === "ask") {
        console.log(`[mirror] wake let through by rule=over_own_voice (${eventId})`);
        verdict = "answer";
      }
    }
    if (verdict === "listen") {
      this.wakeDroppedAt = Number.NEGATIVE_INFINITY;
      attempt.end("not_caught", "nothing_heard");
      this.release(wake, "go_on");
      this.calledUnanswered = true;
      this.listen();
      return;
    }
    if (verdict !== "answer") {
      console.log(`[mirror] false wake, not addressed (${eventId}): ${spoken.slice(0, 120)}`);
      attempt.end("not_for_me", "false_wake");
      this.release(wake, "go_on");
      // Same disposition as a wake that captured nothing at all, which is
      // exactly what this turned out to be.
      this.carryOn();
      const quiet = !this.held && !this.unfinished();
      // Its own voice is nobody repeating themselves.
      if (score !== undefined && verdict !== "echo") this.wakeDroppedAt = Date.now();
      if (!quiet) return;
      this.messages = [];
      // Never nothing: they may well have been talking to it.
      if (score === undefined && spoken.trim().split(/\s+/).length >= 4) {
        this.showNotice('I heard you, but not my name. Say "Edmund" and ask again.');
      } else if (verdict === "ask") this.showNotice("Did you call me? Say it again.");
      else this.showNotice("Didn't catch that.");
      return;
    }

    if (wake) this.wakeDroppedAt = Number.NEGATIVE_INFINITY;
    transcript = stripInvocation(transcript);
    if (trusted) transcript = commandAfterName(transcript);
    // "Hey Edmund. Hey Edmund." in one breath is still only the name.
    const NAMED_AGAIN =
      /^(?:(?:hey|ok|okay|hi|yo)[\s,]*)?(?:edmund|edmond|edman|admund)\s*(?:[.,!?]|$)/i;
    while (NAMED_AGAIN.test(transcript)) transcript = stripInvocation(transcript);
    if (!transcript) {
      if (!wakePath) {
        this.ignoreFollowup(attempt, "noise");
        return;
      }
      attempt.end("not_caught", "nothing_heard");
      this.release(wake, "go_on");
      if (this.held) return;
      // Only the name: listen for the rest.
      if (this.busy() || mentionsInvocation(spoken)) {
        this.calledUnanswered = true;
        this.listen();
        return;
      }
      this.endConversation();
      this.showNotice("Didn't catch that.");
      return;
    }

    // "Keep that up" and "go back" move what is on the glass, at once.
    const command = spokenMirrorCommand(transcript);
    if (command && askedThings(this.store).length > 0) {
      const before = this.calledOff;
      const done = await settle(command, (fn) => fn(this.store), this.config);
      // Closed, or the screen lost, while it was being asked: do no more.
      if (this.calledOff !== before) {
        attempt.end("cancelled", "closed");
        return;
      }
      if (done.revision !== null) {
        console.log(`[mirror] ${command} by voice (${eventId})`);
        attempt.end("answered", command);
        this.release(wake, wake?.interrupt ? "cancel" : "go_on");
        if (this.held) return;
        if (this.busy()) {
          this.restoreProjectionAfterNonTurn();
          return;
        }
        this.endConversation();
        this.queueProjection("idle");
        return;
      }
      // Nothing asked is up, so the words meant something else.
    }

    if (saysWait(transcript)) {
      // Quiet, and nothing dropped: people say it just before adding something.
      attempt.end("cancelled", "wait");
      this.release(wake, "cancel", "user said wait");
      this.deliveryEnabled = true;
      this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
      const running = this.activeTurnId !== null && !this.isIgnored(this.activeTurnId);
      if (running || this.awaitingReply) this.carryOn();
      else await this.settleAfterResponse();
      return;
    }
    const intent = isClosing(transcript) ? "bye" : conversationIntent(transcript);
    if (intent === "bye") {
      console.log(`[mirror] conversation detached by voice (${eventId})`);
      attempt.end("cancelled", "goodbye");
      this.left = true;
      this.attempt?.end(this.attempt.has("first_sound") ? "answered" : "cancelled", "goodbye");
      this.release(wake, "cancel", "user said goodbye");
      this.brain?.leave?.();
      // Leaving is not cancelling: what is still being worked on lands on the glass.
      this.parked = [];
      this.dismissBackgroundWork();
      this.endConversation();
      if (clearsTheGlass(transcript)) this.store.dismissAnswers("voice.closed");
      this.queueProjection("idle");
      return;
    }
    if (intent === "stop") {
      console.log(`[mirror] active work stopped by voice (${eventId})`);
      attempt.end("cancelled", "stop");
      this.left = true;
      this.attempt?.end("cancelled", "stop");
      this.release(wake, "cancel", "user said stop");
      this.cancelWork("mirror user said stop");
      this.dismissBackgroundWork();
      this.endConversation();
      if (clearsTheGlass(transcript)) this.store.dismissAnswers("voice.closed");
      this.queueProjection("idle");
      return;
    }

    if (
      heardWhileSpeaking &&
      !wake?.interrupt &&
      !(wakePath && trusted) &&
      !mentionsInvocation(spoken)
    ) {
      console.log(
        `[mirror] not an interruption, no invocation (${eventId}): ${spoken.slice(0, 120)}`,
      );
      attempt.end("not_for_me", "during_reply");
      this.release(wake, "go_on");
      // The Pi set the overlay to "thinking" when it uploaded this capture, and
      // that phase carries no watchdog — returning without correcting it leaves
      // a spinner on the glass forever.
      this.restoreProjectionAfterNonTurn();
      return;
    }

    // A wake beats it: they said the name. Otherwise its own voice is only
    // suspected if they spoke while it played or just after, and never after its
    // own question, where the same words are the answer.
    if (!wakePath && overVoice && !this.askedQuestion && this.isSelfEcho(transcript)) {
      console.log(`[mirror] ignored by rule=self_echo (${eventId})`);
      // Nothing was really said, so the volley is untouched: keep speaking and
      // reopen the follow-up window rather than starting a turn.
      attempt.end("not_for_me", "self_echo");
      this.release(wake, "go_on");
      this.restoreProjectionAfterNonTurn();
      return;
    }

    // Follow-ups carry no name, so this is the one place overheard talk is
    // turned away.
    if (!wakePath && !heardWhileSpeaking && !mentionsInvocation(spoken)) {
      const verdict = followupVerdict(transcript, {
        askedQuestion: this.askedQuestion,
        household: householdWords(this.config),
      });
      if (verdict !== "take") {
        this.ignoreFollowup(attempt, verdict);
        return;
      }
    }

    // The same question again while it is still being answered: keep the first.
    const words = transcript.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const waiting = this.awaitingReply || this.activeTurnId !== null || this.replyInFlight();
    if (this.unspoken && waiting && words === this.asked.words && Date.now() < this.asked.until) {
      attempt.end("not_for_me", "repeat");
      this.release(wake, "go_on");
      this.restoreProjectionAfterNonTurn();
      return;
    }
    this.asked = { words, until: Date.now() + 15_000 };
    this.calledUnanswered = false;

    console.log(`[mirror] heard (${eventId}): ${transcript.slice(0, 240)}`);
    // A confirmed interruption replaces the spoken answer. While still
    // waiting for an answer, an ordinary addition stays with the same turn.
    const replaced = !!wake?.interrupt || callsItOff(transcript);
    if (replaced && waiting) this.cancelWork("mirror user replaced the request");
    const turn = this.activeTurnId;
    const running = turn !== null && !this.isIgnored(turn);
    const working = !replaced && (running || waiting || this.speechInFlight > 0);
    // A changed request makes a finished answer to the old one stale.
    const stale =
      working && changesIt(transcript) && this.replyInFlight() && this.reply?.full !== null;
    this.attempt?.end(
      this.attempt.has("first_sound") ? "answered" : "cancelled",
      working ? "added_to" : "superseded",
    );
    this.attempt = attempt;
    this.overlapAttempt = overVoice && !wake?.interrupt ? attempt : null;
    if (!this.overlapAttempt) this.overlapAnswers = 0;
    this.left = false;
    const answersUs = this.askedQuestion;
    this.followupRetried = false;
    this.askedQuestion = false;
    this.closeAsked = false;
    this.promised = false;
    this.release(wake, working && !stale ? "go_on" : "cancel");
    // Under a newer wake this is still asked; its answer waits at the gate.
    this.deliveryEnabled = true;
    this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
    this.appendMessage({
      id: userMessageId(eventId),
      role: "user",
      text: transcript,
      final: true,
    });
    this.currentPhase = "thinking";
    this.modelDetail = undefined;
    this.showingWait = false;
    this.unspoken = true;
    this.speechStarted = false;
    this.inHand = {
      wake: wakePath || answersUs || (working && this.inHand.wake),
      at: working ? this.inHand.at : Date.now(),
      tools: working && this.inHand.tools,
    };
    this.queueProjection("thinking");
    this.awaitingReply = true;
    this.deadAir.arm();
    this.hand(transcript, eventId, running);
  }

  /** A clear stop: the running turn and everything waiting for one. */
  private cancelWork(why: string): void {
    this.stoppedAtMs = Date.now();
    this.ignoreActiveTurn();
    this.stops += 1;
    this.owed = 0;
    this.joining = 0;
    this.parked = [];
    this.awaitingReply = false;
    this.pipeline.cancelQueued(this.sessionKey);
    this.brain?.stop();
    this.interruptModel(why);
  }

  /** To the running turn when there is one, else to a turn of its own. */
  private hand(transcript: string, eventId: string, running: boolean): void {
    if (this.brain) {
      this.owed += 1;
      this.brain.ask(transcript, eventId);
      return;
    }
    const queue = () => {
      this.owed += 1;
      this.awaitingReply = true;
      this.pipeline.enqueue(this.sessionKey, this.inboundFor(transcript, eventId));
    };
    if (!running || !this.addToTurn) {
      queue();
      return;
    }
    const stops = this.stops;
    this.joining += 1;
    void this.addToTurn(addedWhileWorking(transcript))
      .catch(() => false)
      .then((joined) => {
        if (stops !== this.stops) return;
        this.joining -= 1;
        if (!joined) queue();
      });
  }

  private judgeWake(spoken: string, { score, at, overSpeech }: Wake): WakeVerdict {
    if (score === undefined) return addressesEdmund(spoken) ? "answer" : "drop";
    // Someone saying it again right after being turned away means it.
    const again = at - this.wakeDroppedAt <= MirrorOrchestrator.WAKE_REPEAT_MS;
    return wakeVerdict(spoken, score, again, overSpeech, (rule) =>
      console.log(`[mirror] wake let through by rule=${rule} score=${score.toFixed(3)}`),
    );
  }

  /** The name and no request: keep any answer going, else open the mic. */
  private listen(): void {
    if (this.held) return;
    // Saying the name again while waiting must not cost the question.
    if (this.busy()) {
      this.restoreProjectionAfterNonTurn();
      return;
    }
    this.deliveryEnabled = true;
    this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
    void this.settleAfterResponse();
  }

  /** A request is with the model, or its answer is still being said. */
  private busy(): boolean {
    return this.replyInFlight() || this.awaitingReply || this.activeTurnId !== null;
  }

  /**
   * Stay silent and keep listening, once: if that was a real follow-up after
   * all it can simply be said again. A second stray capture closes.
   */
  private ignoreFollowup(attempt: Attempt, why: string): void {
    attempt.end("not_for_me", why);
    if (this.held) return;
    if (this.activeTurnId !== null || this.awaitingReply || !this.speechSettled()) {
      this.restoreProjectionAfterNonTurn();
      return;
    }
    if (!this.followupRetried && mirrorConfig(this.config).followup_window) {
      this.followupRetried = true;
      this.deliveryEnabled = true;
      this.conversationUntil = Date.now() + MirrorOrchestrator.CONVERSATION_WINDOW_MS;
      void this.settleAfterResponse();
      return;
    }
    this.endConversation();
    this.queueProjection("idle");
  }

  private replyFor(turnId: string): StreamedReply {
    if (this.reply?.turnId === turnId) return this.reply;
    if (this.reply?.busy) this.previousReply = this.reply;
    const reply: StreamedReply = new StreamedReply(turnId, assistantMessageId(turnId), {
      gate: () => this.replyGate(reply),
      playing: () => this.pendingAudio.size > 0,
      allowed: (soFar) => watchPipeline.outgoing(this.sessionKey, soFar).allow,
      say: (from, chunk) => this.sayChunk(from, chunk),
      queued: () => {
        this.attempt?.mark("first_sentence");
        this.awaitingReply = false;
        this.showingWait = false;
        this.deadAir.cancel();
      },
      holdFirstChars: this.holdFirstChars,
      // The quick voice writes little: every finished sentence is said at once.
      ...(this.brain ? { eager: true } : {}),
      drained: () => {
        this.reply?.poke();
        if (this.activeTurnId !== null || !this.speechSettled()) return;
        this.finalizeReply();
        this.queueProjection("responding");
        void this.settleAfterResponse();
      },
    });
    this.reply = reply;
    return reply;
  }

  private replyGate(reply: StreamedReply): SendGate {
    if (this.held) return "hold";
    if (!this.deliveryEnabled || !this.conversationOpen()) return "drop";
    if (reply === this.reply && this.previousReply?.busy) return "hold";
    return this.pendingAudio.size >= MirrorOrchestrator.MAX_PLAYING ? "hold" : "go";
  }

  /** `stopped`: a stop or a newer request came while it was on its way. */
  private async play(audio: Parameters<MirrorBridge["playAudio"]>[0], requestId: string) {
    this.sending.add(requestId);
    try {
      const delivery = await this.bridge.playAudio(audio, requestId);
      return { ...delivery, stopped: !this.sending.has(requestId) };
    } finally {
      this.sending.delete(requestId);
    }
  }

  private async sayChunk(reply: StreamedReply, chunk: ReplyChunk): Promise<"done" | "hold"> {
    const generation = this.speechGeneration;
    const attempt = this.attempt;
    this.conversationUntil = Math.max(
      this.conversationUntil,
      Date.now() + MirrorOrchestrator.SPEECH_EXTEND_MS,
    );
    this.prepareAssistantMessage(reply.messageId);
    if (this.currentPhase !== "responding") {
      this.currentPhase = "responding";
      this.queueProjection("responding");
    }
    this.rememberSpeech(chunk.text);
    this.speechInFlight += 1;
    const began = Date.now();
    try {
      const audio = await this.voice.synthesize(chunk.text, this.config);
      if (generation !== this.speechGeneration || !this.deliveryEnabled) {
        if (!this.held) {
          this.dropped("cancelled while being made", chunk.text);
          return "done";
        }
      }
      if (this.held) return "hold";
      const synthMs = Date.now() - began;
      const requestId = genId("mirror_audio");
      const delivery = await this.play(
        {
          base64: audio.base64,
          format: audio.format,
          messageId: reply.messageId,
          caption: chunk.caption,
          captionFrom: chunk.captionFrom,
          // Older screens caption only from this, so it rides the last chunk.
          ...(chunk.full !== undefined ? { text: chunk.full } : {}),
        },
        requestId,
      );
      console.log(
        `[mirror] spoke ${chunk.text.length}ch synth=${synthMs}ms` +
          `${audio.engine ? ` via=${audio.engine}` : ""} (streamed)`,
      );
      if (delivery.stopped) {
        this.dropped("stopped while being sent", chunk.text);
        return "done";
      }
      if (delivery.delivered) {
        attempt?.mark("first_sound");
        this.answerHeard(attempt);
        this.expectReport(requestId, playsForMs(audio.base64, chunk.text));
        this.pendingAudio.set(requestId, {
          messageId: reply.messageId,
          text: chunk.caption,
          line: chunk.text,
          generation,
          kind: "stream",
          attempt,
        });
      } else {
        attempt?.set("audio_error", "not_accepted");
        this.unspoken = false;
        this.setAssistantText(reply.messageId, chunk.caption, false);
        console.warn(`[mirror] audio was not accepted: ${delivery.error ?? "unknown"}`);
      }
    } catch (err) {
      attempt?.set("audio_error", "tts");
      this.unspoken = false;
      this.setAssistantText(reply.messageId, chunk.caption, false);
      console.error(`[mirror] tts failed; caption remains readable: ${safeError(err)}`);
    } finally {
      this.speechInFlight -= 1;
    }
    return "done";
  }

  /** Every sentence is out: the caption becomes the whole reply. */
  private finalizeReply(): void {
    const reply = this.reply;
    if (!reply || reply.full === null || reply.busy) return;
    this.finishAssistantMessage(reply.messageId, reply.full);
    this.reply = null;
  }

  private dropped(why: string, text = ""): void {
    console.log(`[mirror] speech dropped (${why})${text ? `: ${text.slice(0, 120)}` : ""}`);
  }

  private cancelReplies(why = "cancelled"): void {
    if (this.reply?.busy || this.previousReply?.busy)
      this.dropped(`${why}, sentences not yet sent`);
    this.reply?.cancel();
    this.previousReply?.cancel();
    this.reply = null;
    this.previousReply = null;
  }

  private pokeReplies(): void {
    this.previousReply?.poke();
    this.reply?.poke();
  }

  /** Something is playing, or a sentence is still waiting to. */
  private replyInFlight(): boolean {
    return (
      this.pendingAudio.size > 0 ||
      (this.reply?.busy ?? false) ||
      (this.previousReply?.busy ?? false)
    );
  }

  private async fillDeadAir(): Promise<void> {
    this.showingWait = true;
    if (this.currentPhase === "responding") this.currentPhase = "thinking";
    this.queueProjection(this.currentPhase);
    const generation = this.speechGeneration;
    const attempt = this.attempt;
    const line = this.acks.next(this.modelPhase === "working");
    const audio = await line.audio;
    // The answer may have caught up while the line was being made ready.
    if (
      !audio ||
      generation !== this.speechGeneration ||
      !this.awaitingReply ||
      this.held ||
      !this.deliveryEnabled ||
      this.speechInFlight > 0 ||
      this.replyInFlight() ||
      this.reply?.writing
    ) {
      return;
    }
    this.rememberSpeech(line.text);
    const requestId = genId("mirror_audio");
    this.speechInFlight += 1;
    try {
      const delivery = await this.play({ base64: audio.base64, format: audio.format }, requestId);
      if (delivery.delivered && !delivery.stopped) {
        attempt?.set("waiting_line", "said");
        this.expectReport(requestId, playsForMs(audio.base64, line.text));
        this.pendingAudio.set(requestId, {
          messageId: requestId,
          text: line.text,
          generation,
          kind: "aside",
          attempt,
        });
      }
    } finally {
      this.speechInFlight -= 1;
      this.pokeReplies();
    }
  }

  /** The answer's own first audio is on its way to the speaker. */
  private answerHeard(attempt: Attempt | null): void {
    if (attempt && this.overlapAttempt === attempt) {
      this.overlapAttempt = null;
      this.overlapAnswers++;
      if (this.nameOnly) console.log("[mirror] rule=name_only after two overlapping replies");
    }
    this.speechStarted = true;
    if (!this.unspoken) return;
    this.unspoken = false;
    this.queueProjection(this.projectionPhase);
  }

  private showNotice(text: string, ms: number = MirrorOrchestrator.NOTICE_MS): void {
    this.clearNotice();
    this.appendMessage({ id: genId("notice"), role: "assistant", text, final: true });
    this.queueProjection("responding");
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      if (this.activeTurnId !== null || this.held || this.awaitingReply) return;
      if (!this.speechSettled()) return;
      this.messages = [];
      this.queueProjection("idle");
    }, ms);
    this.noticeTimer.unref?.();
  }

  private clearNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }

  /**
   * Deliver a normal final response. A detached/superseded voice turn is
   * deliberately silent; automation without a voice turn still renders.
   *
   * A spoken answer goes into the same queue as streamed sentences, so it waits
   * at the same gate while a wake is being checked.
   */
  async deliver(reply: string, turnId?: string): Promise<MirrorDelivery> {
    const clean = speakable(reply);
    if (!clean || clean === "[SILENT]") return { delivered: false, suppressed: true };
    if (turnId && this.isIgnored(turnId)) return { delivered: false, suppressed: true };
    // Left, or the screen was lost: the answer still arrives, silently.
    const left = !this.conversationOpen() || !this.deliveryEnabled;
    if (turnId && !left && !this.ownsTurn(turnId)) return { delivered: false, suppressed: true };
    this.promised = isPromise(clean);
    this.answering = clean;
    this.deadAir.cancel();
    this.awaitingReply = this.owed + this.joining > 0;
    this.showingWait = false;
    if (left) return this.renderPassiveReply(clean, turnId ? 180 : 0);
    const streamed = this.reply?.turnId === turnId && this.reply?.started;
    if (!streamed && !spokenForm(reply)) return this.renderPassiveReply(clean);
    this.askedQuestion = /\?["')\]]*\s*$/.test(clean);
    const out = this.replyFor(turnId ?? genId("final"));
    out.finish(reply);
    if (!this.replyInFlight()) {
      this.finalizeReply();
      this.queueProjection("responding");
    }
    // Held at the gate, this returns at once.
    if (!streamed) await out.settled();
    return { delivered: true };
  }

  async speak(
    reply: string,
    source: "reply" | "tool" = "reply",
    requestId = genId("mirror_audio"),
    messageId = genId("assistant"),
  ): Promise<MirrorDelivery> {
    const clean = speakable(reply);
    if (!clean || clean === "[SILENT]") return { delivered: false, suppressed: true };
    if (this.held && this.conversationOpen() && this.deliveryEnabled) {
      this.parked.push(() => void this.speak(reply, source, requestId, messageId));
      return { delivered: true };
    }
    if (!this.conversationOpen() || !this.deliveryEnabled || this.held) {
      console.log(
        `[mirror] voice suppressed (${source} outside attached conversation): ${clean.slice(0, 120)}`,
      );
      return { delivered: false, suppressed: true };
    }

    this.promised = isPromise(clean);
    this.answering = clean;
    this.conversationUntil = Math.max(
      this.conversationUntil,
      Date.now() + MirrorOrchestrator.SPEECH_EXTEND_MS,
    );
    this.prepareAssistantMessage(messageId);
    this.currentPhase = "responding";
    this.queueProjection("responding");
    const generation = this.speechGeneration;
    // Recorded before synthesis: if the mic hears this coming back, we need to
    // recognize it whether or not playback ultimately succeeded.
    this.rememberSpeech(clean);
    // Synthesis is a gap in which pendingAudio is legitimately empty while more
    // speech is still coming. Counting it keeps "finished speaking" honest —
    // otherwise an utterance that finished before the next one registered would
    // open the follow-up window early, and the listening overlay that follows
    // would cut off the rest of the reply.
    this.deadAir.cancel();
    const attempt = this.attempt;
    this.speechInFlight += 1;
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      this.speechInFlight -= 1;
    };

    const synthBegan = Date.now();
    try {
      const audio = await this.voice.synthesize(clean, this.config);
      const synthMs = Date.now() - synthBegan;
      if (generation === this.speechGeneration && this.deliveryEnabled && this.held) {
        this.parked.push(() => void this.speak(reply, source, requestId, messageId));
        return { delivered: true };
      }
      if (generation !== this.speechGeneration || !this.deliveryEnabled) {
        this.dropped("cancelled while being made", clean);
        return { delivered: false, suppressed: true };
      }
      const sendBegan = Date.now();
      const delivery = await this.play(
        {
          base64: audio.base64,
          format: audio.format,
          text: clean,
          messageId,
        },
        requestId,
      );
      // Time-to-audio is the whole product here, and this stretch used to be a
      // silent hole in the log: a reply could take ten seconds between "model
      // finished" and "outbound sent" with nothing to say where it went.
      console.log(
        `[mirror] spoke ${clean.length}ch synth=${synthMs}ms` +
          `${audio.engineMs !== undefined ? ` engine=${audio.engineMs}ms` : ""}` +
          `${audio.engine ? ` via=${audio.engine}` : ""} send=${Date.now() - sendBegan}ms`,
      );
      if (delivery.stopped) {
        this.dropped("stopped while being sent", clean);
        return { delivered: false, suppressed: true };
      }
      if (delivery.delivered) {
        // Ownership passes to pendingAudio before the count is released, so
        // there is never an instant where this utterance is untracked.
        attempt?.mark("first_sound");
        this.answerHeard(attempt);
        this.expectReport(requestId, playsForMs(audio.base64, clean));
        this.pendingAudio.set(requestId, {
          messageId,
          text: clean,
          generation,
          attempt,
        });
        return { delivered: true };
      }
      console.warn(`[mirror] audio was not accepted: ${delivery.error ?? "unknown"}`);
      attempt?.set("audio_error", "not_accepted");
      this.unspoken = false;
      this.finishAssistantMessage(messageId, clean);
      this.queueProjection("responding");
      release();
      if (this.speechSettled()) await this.settleAfterResponse();
      return { delivered: true, ...(delivery.error ? { error: delivery.error } : {}) };
    } catch (err) {
      console.error(`[mirror] tts failed; caption remains readable: ${safeError(err)}`);
      attempt?.set("audio_error", "tts");
      this.unspoken = false;
      this.finishAssistantMessage(messageId, clean);
      this.queueProjection("responding");
      release();
      if (this.speechSettled()) await this.settleAfterResponse();
      return { delivered: true };
    } finally {
      release();
    }
  }

  /**
   * True when nothing is speaking and nothing is on its way to speaking.
   *
   * Both halves matter: pendingAudio covers utterances the screen is playing,
   * the counter covers ones still being synthesized. Testing only the former
   * treats the gap between two utterances as the end of the reply.
   */
  private speechSettled(): boolean {
    return this.speechInFlight === 0 && !this.replyInFlight();
  }

  /**
   * Put the screen back where it belongs after a capture that started no turn.
   *
   * The Pi projects "thinking" the moment it uploads an utterance, and unlike
   * the listening phases that one has no watchdog behind it. Any path that
   * decides the capture was not really a request therefore has to say what the
   * mirror should show instead, or it sits on a spinner indefinitely.
   */
  private restoreProjectionAfterNonTurn(): void {
    if (this.held) return;
    if (this.replyInFlight()) {
      // He is still talking; the reply that was ducked continues.
      this.currentPhase = "responding";
      this.queueProjection("responding");
      return;
    }
    if (this.awaitingReply) {
      this.queueProjection(this.currentPhase);
      return;
    }
    if (this.speechSettled()) {
      void this.settleAfterResponse();
      return;
    }
    this.queueProjection("idle");
  }

  private async settleAfterResponse(): Promise<void> {
    if (!this.deliveryEnabled || !this.conversationOpen() || this.held) return;
    if (this.awaitingReply) return;
    if (this.activeTurnId === null) {
      const failed = this.attempt?.fields.has("audio_error") && !this.attempt.has("first_sound");
      this.attempt?.end(failed ? "failed" : "answered", failed ? "playback" : undefined);
      this.prepare();
    }
    if (this.closeAsked && !this.askedQuestion && !this.unfinished({ jobs: false })) {
      console.log("[mirror] conversation closed (everything asked is out)");
      return this.fold();
    }
    if (this.nameOnly) return this.carryOn();
    if (mirrorConfig(this.config).followup_window) {
      const delivery = await this.bridge.requestFollowup();
      if (delivery.delivered) return;
      console.warn(`[mirror] follow-up unavailable: ${delivery.error ?? "screen offline"}`);
    }
    if (this.backgroundActive()) {
      this.holdForBackground();
      return;
    }
    this.endConversation();
    this.queueProjection("idle");
  }

  /** Jobs still worth showing — live, and not dismissed by an explicit exit. */
  private waitingJobCount(): number {
    let count = 0;
    for (const id of this.backgroundJobs) if (!this.dismissedJobs.has(id)) count += 1;
    return count;
  }

  /** Should background work be holding the glass right now? */
  private backgroundActive(): boolean {
    if (this.waitingJobCount() === 0) return false;
    if (this.backgroundSince === 0) return false;
    return Date.now() - this.backgroundSince < MirrorOrchestrator.BACKGROUND_MAX_MS;
  }

  /**
   * Keep the dock alive for work that outlives its conversation.
   *
   * The thread is dropped (that exchange is over) but the waterline, the
   * presence and a working line stay, and the volley stays ATTACHED so the
   * eventual result is spoken rather than appearing silently.
   */
  private holdForBackground(): void {
    this.holdingForBackground = true;
    this.deliveryEnabled = true;
    this.conversationUntil = Math.max(
      this.conversationUntil,
      Date.now() + MirrorOrchestrator.BACKGROUND_HOLD_MS,
    );
    this.currentPhase = "working";
    this.queueProjection("working");
  }

  /**
   * Put the running jobs on the glass, and take them off when they finish.
   *
   * Written by the daemon rather than the model, because the model cannot see
   * them: `start_job` runs inside an MCP subprocess, so the turn that
   * started a job ends without ever learning whether it is still going. A
   * roster the model wrote would be a claim about the past.
   *
   * The TTL is the safety net and it is deliberately short. This is re-upserted
   * on every reconcile tick, so a live roster stays fresh indefinitely — but if
   * this process dies, or the watch stops, or the removal below never runs, the
   * widget expires on its own within a tick or two. A status display that
   * outlives the thing it reports is worse than no status display: it says work
   * is happening when nothing is.
   */
  private syncAgentRoster(jobs: readonly MirrorBackgroundJob[]): void {
    const waiting = jobs.filter((job) => !this.dismissedJobs.has(job.id));
    try {
      if (waiting.length === 0) {
        if (this.rosterShown) {
          this.store.removeContent(MirrorOrchestrator.ROSTER_ID, "background.idle");
          this.rosterShown = false;
        }
        return;
      }
      const now = Date.now();
      this.store.upsertContent(
        {
          id: MirrorOrchestrator.ROSTER_ID,
          page: "home",
          // Just above the waterline, beside the presence that is already
          // moving for these same jobs. Low priority: it is a footnote on the
          // conversation, not an answer.
          zone: "lower_third",
          presentation: "widget",
          component: "agent_activity",
          props: {
            jobs: waiting.slice(0, 6).map((job) => ({
              task: job.task.slice(0, 240),
              since: humanSince(now - job.spawnedAtMs),
            })),
          },
          lifespan: "ephemeral",
          priority: -20,
          expiresAtMs: now + MirrorOrchestrator.ROSTER_TTL_MS,
        },
        "background.roster",
      );
      this.rosterShown = true;
    } catch (err) {
      // Never a reason to disturb the conversation. The next tick corrects it,
      // and if it does not, the TTL removes it.
      console.warn(
        `[mirror] could not update the agent roster: ${(err as Error).message.slice(0, 160)}`,
      );
    }
  }

  private renderPassiveReply(text: string, extraSeconds = 0): MirrorDelivery {
    try {
      const ttlSeconds = mirrorConfig(this.config).default_ttl_seconds + extraSeconds;
      this.store.upsertContent(
        {
          id: "system:last-response",
          page: "home",
          zone: "lower_third",
          presentation: "widget",
          component: "text_block",
          props: {
            eyebrow: "Edmund",
            text,
            tone: "default",
          },
          lifespan: "ephemeral",
          priority: 80,
          expiresAtMs: Date.now() + ttlSeconds * 1_000,
        },
        "channel.final",
      );
      return { delivered: true };
    } catch (err) {
      return { delivered: false, error: safeError(err) };
    }
  }

  /** The conversation is still this turn's, whether or not a wake is holding it. */
  private ownsTurn(turnId: string): boolean {
    return (
      this.activeTurnId === turnId &&
      !this.isIgnored(turnId) &&
      this.deliveryEnabled &&
      this.conversationOpen()
    );
  }

  private acceptsTurn(turnId: string): boolean {
    return this.ownsTurn(turnId) && !this.held;
  }

  private isIgnored(turnId: string): boolean {
    return this.ignoredTurns.has(turnId);
  }

  private ignoreActiveTurn(): void {
    if (this.activeTurnId) this.ignoredTurns.add(this.activeTurnId);
  }

  /** Remember what we said, so we can recognize it coming back through the mic. */
  private rememberSpeech(text: string): void {
    const now = Date.now();
    this.recentSpeech = this.recentSpeech.filter(
      (entry) => now - entry.at < MirrorOrchestrator.ECHO_MEMORY_MS,
    );
    const words = echoWords(text);
    if (words.size > 0) this.recentSpeech.push({ words, at: now });
  }

  /**
   * True when an utterance is mostly words we just spoke.
   *
   * Word-set containment rather than string matching: STT of room audio garbles
   * order and drops words, so "then we add the tuna and just stir" comes back
   * as a lossy subset of what was said, never as a substring of it.
   */
  private isSelfEcho(transcript: string): boolean {
    const now = Date.now();
    this.recentSpeech = this.recentSpeech.filter(
      (entry) => now - entry.at < MirrorOrchestrator.ECHO_MEMORY_MS,
    );
    if (this.recentSpeech.length === 0) return false;
    const heard = [...echoWords(transcript)];
    // Short utterances are real replies ("yes", "no thanks", "do it") and would
    // trip any overlap test by chance.
    if (heard.length < MirrorOrchestrator.ECHO_MIN_WORDS) return false;
    // Compared against everything recently spoken at once, not utterance by
    // utterance: a reply goes out as several sentences, and the mic captures
    // across those boundaries, so the echo of one capture routinely spans two
    // of them and would clear neither on its own.
    const spoken = new Set<string>();
    for (const entry of this.recentSpeech) {
      for (const word of entry.words) spoken.add(word);
    }
    const shared = heard.filter((word) => spoken.has(word)).length;
    return shared / heard.length >= MirrorOrchestrator.ECHO_OVERLAP;
  }

  private conversationOpen(): boolean {
    if (Date.now() < this.conversationUntil) return true;
    // A turn that runs long is still his to hear.
    const owed = this.awaitingReply || this.activeTurnId !== null;
    // ...but not for ever: a turn that never comes back must not hold it open.
    const young = Date.now() - this.inHand.at < MirrorOrchestrator.BACKGROUND_MAX_MS;
    if (this.deliveryEnabled && owed && young) return true;
    // Work he is waiting on holds the volley past the idle window, so its
    // result reaches him the way he asked for it rather than as a silent
    // repaint of the glass.
    return this.backgroundActive();
  }

  private endConversation(): void {
    this.attempt?.end(this.attempt.has("first_sound") ? "answered" : "cancelled", "closed");
    this.deadAir.cancel();
    this.cancelReplies("conversation over");
    if (this.pendingAudio.size > 0) this.dropped("conversation over, still playing");
    this.closeAsked = false;
    this.parked = [];
    this.awaitingReply = false;
    this.showingWait = false;
    this.unspoken = false;
    this.askedQuestion = false;
    this.pendingAudio.clear();
    this.deliveryEnabled = false;
    this.conversationUntil = 0;
    this.messages = [];
    this.speechGeneration += 1;
    this.holdingForBackground = false;
    // Deliberately NOT a dismissal. Most calls here are timeouts, errors and
    // screen drops, and a job must survive those — the next reconcile re-opens
    // the dock for it. Only an explicit exit calls dismissBackgroundWork.
    this.backgroundSince = 0;
  }

  /**
   * Stop background work from holding the glass, without cancelling it.
   *
   * "Bye" and Close() are decisions about the SCREEN. The job keeps running
   * and still reports when it finishes; it just stops being a reason to keep
   * the dock lit. Scoped to the jobs live at this moment so a later one is not
   * silently pre-dismissed.
   */
  private dismissBackgroundWork(): void {
    for (const id of this.backgroundJobs) this.dismissedJobs.add(id);
    this.holdingForBackground = false;
    this.backgroundSince = 0;
  }

  private appendMessage(message: MirrorConversationMessage): void {
    this.messages.push(message);
    if (this.messages.length > 12) this.messages.splice(0, this.messages.length - 12);
  }

  private setAssistantText(messageId: string, text: string, final: boolean): void {
    const existing = this.messages.find((message) => message.id === messageId);
    if (!existing) return;
    existing.text = text.slice(0, 4_000);
    existing.final = final;
  }

  private prepareAssistantMessage(messageId: string): void {
    if (this.messages.some((message) => message.id === messageId)) return;
    this.appendMessage({ id: messageId, role: "assistant", text: "", final: false });
  }

  private finishAssistantMessage(messageId: string, text: string): void {
    const existing = this.messages.find((message) => message.id === messageId);
    if (existing) {
      existing.text = text.slice(0, 4_000);
      existing.final = true;
      return;
    }
    this.appendMessage({
      id: messageId,
      role: "assistant",
      text: text.slice(0, 4_000),
      final: true,
    });
  }

  /**
   * Coalesces model text deltas by WebSocket acknowledgement, not time.
   * At most one overlay frame is in flight; if more stream events arrive,
   * the next frame contains the newest complete projection.
   */
  private queueProjection(
    phase: "idle" | "listening" | "thinking" | "working" | "responding",
  ): void {
    // While the screen is listening for a wake's words, the glass is its own.
    if (this.openWake) return;
    this.projectionPhase = phase;
    this.projectionDirty = true;
    if (!this.projectionInFlight) void this.drainProjection();
  }

  private async drainProjection(): Promise<void> {
    if (this.projectionInFlight) return;
    this.projectionInFlight = true;
    try {
      while (this.projectionDirty) {
        this.projectionDirty = false;
        let phase = this.projectionPhase;
        const holding = this.holdingForBackground && this.activeTurnId === null;
        // An EMPTY array, not undefined: the screen treats a missing list as
        // "keep what you had", so omitting it would leave the finished
        // exchange sitting under a dock that is now about something else.
        const messages = holding
          ? []
          : phase === "idle"
            ? undefined
            : this.messages.map((message) => ({ ...message }));
        // One waiting state up to the first spoken word, and none after it.
        if (!holding && phase !== "idle" && phase !== "listening") {
          if (this.unspoken) phase = "thinking";
          else if (this.speechStarted && this.activeTurnId !== null) phase = "responding";
        }
        // The detail only rides along with "working" — that is the phase that
        // can sit unchanged for minutes and needs to prove it is still moving.
        const detail = holding
          ? backgroundDetail(this.waitingJobCount())
          : phase === "working"
            ? this.modelDetail
            : phase === "thinking"
              ? ((this.unspoken ? this.modelDetail : undefined) ??
                (this.showingWait ? "one moment" : undefined))
              : undefined;
        const agents = Math.min(8, this.waitingJobCount());
        await this.bridge.setOverlay({
          phase,
          ...(messages ? { messages } : {}),
          ...(detail ? { detail } : {}),
          ...(agents > 0 ? { agents } : {}),
        });
      }
    } finally {
      this.projectionInFlight = false;
      if (this.projectionDirty) void this.drainProjection();
    }
  }

  private inboundFor(transcript: string, eventId: string): InboundMessage {
    const now = Date.now();
    const rowId = now * 1_000 + (this.syntheticSequence++ % 1_000);
    return {
      rowId,
      msgGuid: `mirror-${eventId}-${genId("turn")}`,
      chatIdentifier: this.sessionKey,
      chatGuid: this.sessionKey,
      isGroup: false,
      fromHandle: this.config.alerts.operator_handle || "mirror-voice",
      fromMe: false,
      text: transcript,
      timestampMs: now,
      attachments: [],
      attachmentTranscripts: {},
      service: "mirror",
      replyToGuid: null,
      // The microphone already ended this turn: nothing more is coming.
      endpointed: true,
    };
  }
}

/** What the running turn is shown when they keep talking. */
function addedWhileWorking(words: string): string {
  return [
    "[SYSTEM: they said more to the mirror while you work]",
    "It adds to or changes what they asked. Fold it in and answer all of it in your final reply,",
    "out loud. Do not drop the earlier request.",
    "",
    sanitizeInbound(words),
  ].join("\n");
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 240);
}

/**
 * The line under WORKING while only background jobs are holding the dock.
 *
 * Same register as the model's own tool notes (lower-case prose, honest about
 * being vague): it exists to prove the mirror has not forgotten, not to
 * itemise what is running.
 */
function backgroundDetail(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count === 1 ? "still working in the background" : `${count} jobs still running`;
}

function assistantMessageId(turnId: string): string {
  return `assistant:${turnId}`.slice(0, 96);
}

function userMessageId(eventId: string): string {
  return `user:${eventId}`.replace(/[^a-zA-Z0-9:_.-]/g, "_").slice(0, 96);
}

/**
 * How long a job has been going, in the coarsest unit that is still true.
 *
 * Seconds on a wall are noise — nobody reads "1 min 47 s" off a mirror, and a
 * figure that changes every second makes the eye return to it. Minutes settle.
 */
function humanSince(elapsedMs: number): string {
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? "1 hr" : `${hours} hr`;
}
