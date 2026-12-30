/**
 * One Phonon process for every channel that speaks in a Phonon voice.
 *
 * The model is ~430 MB and says a sentence in well under a second, so calls
 * and the mirror share it instead of loading one each. The sidecar answers
 * one request at a time, so requests are lined up here: a call's sentence goes
 * ahead of any mirror sentence still waiting, and waits for at most the one
 * already being made.
 */

import { type KokoroAudio, SpeechSidecar } from "./speech-sidecar.ts";

export type PhononUser = "call" | "mirror";

export type PhononHandle = {
  synthesize: (text: string, voice: string, speed?: number) => Promise<KokoroAudio | null>;
  warmup: () => Promise<void>;
  voices: () => Promise<string[] | null>;
  /** Let go. The process stops when nothing holds it. */
  stop: () => void;
};

type Sidecar = Pick<SpeechSidecar, "synthesize" | "warmup" | "voices" | "stop">;

export type PhononOptions = {
  /** The voice warmed as the process boots; "" warms none. */
  voice: string;
  /** Asked each time it matters; true keeps the process loaded when idle. */
  resident?: () => boolean;
};

export type SidecarFactory = (voice: string, resident: () => boolean) => Sidecar;

const spawnPhonon: SidecarFactory = (voice, resident) =>
  new SpeechSidecar({ engine: "phonon", voice, sttModel: "", tag: "speech", resident });

export function phononPool(create: SidecarFactory = spawnPhonon) {
  let sidecar: Sidecar | null = null;
  /** Each holder's say on whether the process stays loaded. */
  const holders = new Set<() => boolean>();
  let busy = false;
  const waiting: Record<PhononUser, (() => void)[]> = { call: [], mirror: [] };

  return (user: PhononUser, options: PhononOptions): PhononHandle => {
    const resident = options.resident ?? (() => false);
    holders.add(resident);
    let released = false;
    const shared = () => {
      sidecar ??= create(options.voice, () => [...holders].some((wants) => wants()));
      return sidecar;
    };
    return {
      synthesize: async (text, voice, speed) => {
        if (released) return null;
        if (busy) await new Promise<void>((go) => waiting[user].push(go));
        busy = true;
        try {
          return released ? null : await shared().synthesize(text, voice, speed);
        } finally {
          const next = waiting.call.shift() ?? waiting.mirror.shift();
          if (next) next();
          else busy = false;
        }
      },
      warmup: async () => {
        if (!released) await shared().warmup();
      },
      voices: async () => (released ? null : shared().voices()),
      stop: () => {
        if (released) return;
        released = true;
        holders.delete(resident);
        if (holders.size > 0) return;
        sidecar?.stop();
        sidecar = null;
      },
    };
  };
}

/** The daemon's one Phonon process. */
export const sharedPhonon = phononPool();
