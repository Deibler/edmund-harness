/**
 * One reply, said while it is being written.
 *
 * Text goes through ReplyStream (what is safe to say) into SpeechQueue (in
 * order, a few at a time). The final reply then adds only what is left.
 */

import { speechChunks } from "../../../src/voice/text.ts";
import { ReplyStream, spokenForm } from "./reply-stream.ts";
import { type SendGate, SpeechQueue } from "./speech-queue.ts";

export type ReplyChunk = {
  text: string;
  /** Everything said so far including this chunk, and where this chunk starts. */
  caption: string;
  captionFrom: number;
  /** The whole reply, only on its last chunk. */
  full?: string;
};

export type StreamedReplyDeps = {
  gate: () => SendGate;
  playing: () => boolean;
  /** False when this text must not be said (the security watch). */
  allowed: (soFar: string) => boolean;
  say: (reply: StreamedReply, chunk: ReplyChunk) => Promise<"done" | "hold">;
  queued: () => void;
  /** Tests of the queue shorten the first sentence's hold. */
  holdFirstChars?: number;
  /** Say each sentence the moment it is finished (see ReplyStream). */
  eager?: boolean;
  drained: (reply: StreamedReply) => void;
};

export class StreamedReply {
  /** What has been handed to the screen. */
  said = "";
  /** The final reply, once the turn has delivered it. */
  full: string | null = null;
  private refused = false;
  private readonly stream: ReplyStream;
  private readonly queue: SpeechQueue;
  private readonly deps: StreamedReplyDeps;

  constructor(
    readonly turnId: string,
    readonly messageId: string,
    deps: StreamedReplyDeps,
  ) {
    this.deps = deps;
    this.stream = new ReplyStream(deps.holdFirstChars, deps.eager);
    this.queue = new SpeechQueue({
      gate: deps.gate,
      playing: deps.playing,
      drained: () => deps.drained(this),
      send: async (text) => {
        const captionFrom = this.said.length;
        const caption = this.said ? `${this.said} ${text}` : text;
        const last = this.queue.empty && this.full !== null;
        const result = await deps.say(this, {
          text,
          caption,
          captionFrom,
          ...(last ? { full: this.full! } : {}),
        });
        if (result === "done") this.said = caption;
        return result;
      },
    });
  }

  push(delta: string): void {
    if (this.full !== null) return;
    for (const sentence of this.stream.push(delta)) this.enqueue(sentence);
  }

  /** Closing is no reason to drop a sentence: all that is written gets said. */
  keep(): void {
    if (this.full !== null) return;
    for (const sentence of this.stream.flush()) this.enqueue(sentence);
  }

  /** A tool call: nothing written before it is in the final reply. */
  toolStarted(): void {
    if (this.full !== null) return;
    if (this.deps.eager) {
      for (const sentence of this.stream.flush()) this.enqueue(sentence);
      return;
    }
    this.stream.forget(this.queue.clear());
    this.stream.toolStarted();
  }

  /** True once any sentence has been released ahead of the final reply. */
  get started(): boolean {
    return this.stream.spokeAnything;
  }

  get writing(): boolean {
    return this.full === null && this.stream.writing();
  }

  get busy(): boolean {
    return this.queue.busy;
  }

  finish(finalReply: string): void {
    const rest = this.stream.remainder(finalReply);
    this.full = spokenForm(finalReply);
    for (const chunk of speechChunks(rest, 6)) this.enqueue(chunk);
    this.queue.poke();
  }

  poke(): void {
    this.queue.poke();
  }

  /** Resolves once all that can be said now is with the screen. */
  settled(): Promise<void> {
    return this.queue.settled();
  }

  cancel(): void {
    this.queue.clear();
  }

  private enqueue(sentence: string): void {
    if (this.refused) return;
    if (!this.deps.allowed(`${this.said} ${sentence}`)) {
      this.refused = true;
      this.queue.clear();
      return;
    }
    this.deps.queued();
    this.queue.push(sentence);
  }
}
