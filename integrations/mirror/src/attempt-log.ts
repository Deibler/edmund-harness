/**
 * One log line for each time someone tried to talk to the mirror.
 *
 * Times and reasons only: nothing anyone said ever goes in here. Times after
 * the upload arrived are offsets from that moment.
 */

export type AttemptOutcome =
  | "answered"
  | "not_caught"
  | "not_for_me"
  | "unsure_dropped"
  | "cancelled"
  | "failed";

export type AttemptMark =
  | "model_start"
  | "first_sentence"
  | "first_sound"
  | "play_start"
  | "play_end";

const MARKS: AttemptMark[] = [
  "model_start",
  "first_sentence",
  "first_sound",
  "play_start",
  "play_end",
];

export class Attempt {
  readonly fields = new Map<string, string>();
  private readonly marks = new Map<AttemptMark, number>();
  /** When the recording reached this Mac; 0 while still waiting for it. */
  private arrivedAt = 0;
  done = false;

  constructor(private readonly write: (line: string) => void) {}

  arrived(at = Date.now()): void {
    this.arrivedAt = at;
  }

  get awaitingAudio(): boolean {
    return this.arrivedAt === 0;
  }

  set(name: string, value: string | number): void {
    this.fields.set(name, String(value));
  }

  /** The first time something happened; later calls keep the first. */
  mark(name: AttemptMark, at = Date.now()): void {
    if (!this.marks.has(name)) this.marks.set(name, at);
  }

  has(name: AttemptMark): boolean {
    return this.marks.has(name);
  }

  /** The last time something happened. */
  latest(name: AttemptMark, at = Date.now()): void {
    this.marks.set(name, at);
  }

  end(outcome: AttemptOutcome, why?: string): void {
    if (this.done) return;
    this.done = true;
    const offsets = MARKS.flatMap((name) => {
      const at = this.marks.get(name);
      return at === undefined || !this.arrivedAt
        ? []
        : [`${name}=+${Math.round(at - this.arrivedAt)}ms`];
    });
    this.write(
      [
        `[mirror] attempt outcome=${outcome}`,
        ...(why ? [`why=${why}`] : []),
        ...[...this.fields].map(([name, value]) => `${name}=${value}`),
        ...offsets,
      ].join(" "),
    );
  }
}

/**
 * How long the recording had been quiet when it closed, read off the audio
 * itself: the gap between the last word and the upload. Null when the bytes
 * are not the 16-bit WAV the mirror records.
 */
export function recordingShape(wavBase64: string): { seconds: number; quietMs: number } | null {
  const wav = Buffer.from(wavBase64, "base64");
  if (wav.length < 46 || wav.toString("ascii", 0, 4) !== "RIFF") return null;
  const rate = wav.readUInt32LE(24);
  if (rate < 8_000 || wav.readUInt16LE(34) !== 16) return null;
  const window = Math.round(rate * 0.05);
  const levels: number[] = [];
  for (let start = 44; start + 2 * window <= wav.length; start += 2 * window) {
    let sum = 0;
    for (let i = 0; i < window; i += 1) sum += wav.readInt16LE(start + 2 * i) ** 2;
    levels.push(Math.sqrt(sum / window));
  }
  const peak = levels.reduce((max, level) => Math.max(max, level), 0);
  let quiet = 0;
  while (quiet < levels.length && levels[levels.length - 1 - quiet]! < peak * 0.1) quiet += 1;
  return { seconds: (wav.length - 44) / 2 / rate, quietMs: peak > 0 ? quiet * 50 : 0 };
}
