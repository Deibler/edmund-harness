import { join } from "node:path";
import { routeVoice } from "../../../src/calls/voice-router.ts";
import {
  DEFAULT_CALL_VOICE,
  type VoiceSettings,
  VoiceSettingsStore,
  engineOf,
  phononName,
  validVoiceSettings,
} from "../../../src/calls/voice-settings.ts";
import type { Config } from "../../../src/config/config.ts";
import { generateAudio } from "../../../src/tools/openrouter-http.ts";
import { log } from "../../../src/util/log.ts";
import { type PhononHandle, sharedPhonon } from "../../../src/voice/shared-phonon.ts";
import { mirrorConfig } from "../config.ts";
import { SpeechSidecar } from "./speech.ts";
import { householdHint } from "./vocabulary.ts";

// Shared with FaceTime calls; they live in core so neither channel imports the other.
export { speakable, speechChunks } from "../../../src/voice/text.ts";

/**
 * Mirror voice I/O. Both directions run locally when [mirror].kokoro_enabled
 * and the sidecar is provisioned, with the hosted OpenRouter path kept as an
 * automatic fallback on either side.
 *
 * STT: local first (Parakeet or Whisper, [mirror].local_stt_model). Only if unavailable, OpenRouter's
 * OpenAI-compatible /audio/transcriptions — voxtral-mini-transcribe, whisper-large-v3 if it errors.
 *
 * TTS: local first, in the voice calls use ([mirror].voice overrides it): Phonon
 * or Kokoro, with Kokoro standing in for Phonon, then OpenRouter. Every path
 * produces 24 kHz mono PCM16 and shares the WAV wrapper below, so the Pi sees one format no matter
 * which one spoke.
 */

// Same model constellation's remote-mic voice flow uses — proven on this
// exact mic/room. whisper-large-v3 stays as the structural fallback.
const STT_MODEL = "mistralai/voxtral-mini-transcribe";
const STT_FALLBACK_MODEL = "openai/whisper-large-v3";
const MAX_UTTERANCE_BYTES = 8 * 1024 * 1024;
const MAX_TTS_BYTES = 8 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 45_000;
/**
 * Longest a mirror line waits on Phonon before Kokoro says it. Phonon takes
 * under 1 s for 180 characters and 0.7 s to load (2026-12-30), so only a wedged
 * or first-ever (downloading) process gets here.
 */
const PHONON_WAIT_MS = 5_000;

export async function transcribeUtterance(wavBase64: string, config: Config): Promise<string> {
  const estimatedBytes = Math.floor((wavBase64.length * 3) / 4);
  if (estimatedBytes < 44 || estimatedBytes > MAX_UTTERANCE_BYTES) {
    throw new Error("utterance size is outside the accepted bounds");
  }
  // Silence is a successful local answer. Only a missing or failed
  // recognizer (null) permits sending the recording off this Mac.
  const local = speechSidecar(config);
  if (local) {
    const heard = await local.transcribe(wavBase64, householdHint(config));
    if (heard !== null) return heard;
  }

  console.warn("[mirror] local stt unavailable — using hosted transcription");
  try {
    return await transcribeViaEndpoint(wavBase64, config, STT_MODEL);
  } catch (err) {
    console.warn(`[mirror] voxtral stt failed (${(err as Error).message}) — whisper fallback`);
    return transcribeViaEndpoint(wavBase64, config, STT_FALLBACK_MODEL);
  }
}

/**
 * For a recording that may not have been meant for the mirror: this Mac only,
 * never a hosted service, and with no hint, which would nudge the recognizer
 * into hearing the name. Null when local recognition is not available.
 */
export async function transcribeLocally(wavBase64: string, config: Config): Promise<string | null> {
  if (Math.floor((wavBase64.length * 3) / 4) > MAX_UTTERANCE_BYTES) return null;
  return (await speechSidecar(config)?.transcribe(wavBase64, "")) ?? null;
}

async function transcribeViaEndpoint(
  wavBase64: string,
  config: Config,
  model: string,
): Promise<string> {
  const form = new FormData();
  form.append(
    "file",
    new File([Buffer.from(wavBase64, "base64")], "utterance.wav", { type: "audio/wav" }),
  );
  form.append("model", model);
  // Vocabulary bias — the wake word is a name ASR models love to mangle.
  form.append("prompt", "Voice commands to Edmund, a smart mirror assistant.");
  const res = await fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.keys.openrouter}` },
    body: form,
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`transcriptions provider returned HTTP ${res.status}`);
  }
  const json = (await res.json()) as { text?: string };
  return (json.text ?? "").trim();
}

// One recognizer for the mirror. Kokoro can join it on demand without
// loading a second copy of the recognizer.
let sidecar: SpeechSidecar | null = null;

function speechSidecar(config: Config): SpeechSidecar | null {
  if (!mirrorConfig(config).kokoro_enabled) return null;
  if (!sidecar) {
    const candidate = new SpeechSidecar(config);
    // Look up the current voice again after an idle unload or a crash.
    candidate.deferKokoro = () => engineOf(mirrorVoice(config).voice) === "phonon";
    if (!candidate.installed()) {
      // Name what is missing once, at first use, then stop trying. Silently
      // running on the slower hosted path would look like Kokoro "not helping".
      console.warn(
        `[mirror] kokoro_enabled but not provisioned (missing ${candidate.missingPaths().join(", ")}); using hosted speech — run scripts/install-kokoro.sh`,
      );
      mirrorConfig(config).kokoro_enabled = false;
      return null;
    }
    sidecar = candidate;
  }
  return sidecar;
}

let phonon: PhononHandle | null = null;

function phononSpeech(voice: string): PhononHandle {
  phonon ??= sharedPhonon("mirror", { voice });
  return phonon;
}

/** The mirror's own override if it has a usable one, else the call voice. */
export function mirrorVoice(config: Config): VoiceSettings {
  const mirror = mirrorConfig(config);
  const callsOn = config.facetime?.enabled || config.voice_lab?.enabled;
  const untuned = {
    voice: callsOn ? config.facetime.kokoro_voice || DEFAULT_CALL_VOICE : mirror.kokoro_voice,
    speed: 1,
  };
  const dataDir = config.paths?.data_dir;
  const tuned = dataDir
    ? new VoiceSettingsStore(join(dataDir, "calls", "voice.json"), untuned).get()
    : untuned;
  if (!mirror.voice) return tuned;
  const own = validVoiceSettings({ voice: mirror.voice, speed: tuned.speed });
  if (own.ok) return own.settings;
  log.warn("mirror", "[mirror] voice ignored", { error: own.error });
  return tuned;
}

export function mirrorVoiceKey(config: Config): string {
  const { voice, speed } = mirrorVoice(config);
  return `${voice}@${speed}`;
}

/** One line in the mirror's voice, on this Mac. Null when no local engine can. */
async function sayLocally(text: string, config: Config, kokoro: SpeechSidecar) {
  const { voice, speed } = mirrorVoice(config);
  const say = routeVoice({
    phonon: async (line, name, pace) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PHONON_WAIT_MS);
      });
      try {
        return await Promise.race([phononSpeech(name).synthesize(line, name, pace), late]);
      } finally {
        clearTimeout(timer);
      }
    },
    kokoro: (line, name, pace) => kokoro.synthesize(line, name, pace),
    fallbackVoice: mirrorConfig(config).kokoro_voice,
    warn: (message, fields) => log.warn("mirror", message, fields),
  });
  return say(text, voice, speed);
}

/**
 * Start local speech ahead of the utterance. Called on a wake, so the model
 * loads overlap with the person speaking. No-op when local speech is disabled,
 * unprovisioned or already loaded.
 */
export async function warmLocalSpeech(config: Config): Promise<void> {
  const local = speechSidecar(config);
  if (!local) return;
  const { voice } = mirrorVoice(config);
  await Promise.all([
    mirrorConfig(config).local_stt_model || engineOf(voice) === "kokoro"
      ? local.warmup()
      : undefined,
    engineOf(voice) === "phonon" ? phononSpeech(phononName(voice)).warmup() : undefined,
  ]);
}

/** Release the sidecar's memory on daemon shutdown. */
export function stopLocalTts(): void {
  sidecar?.stop();
  sidecar = null;
  phonon?.stop();
  phonon = null;
}

export async function synthesizeSpeech(
  text: string,
  config: Config,
): Promise<{ base64: string; format: "wav"; engine?: "local" | "hosted"; engineMs?: number }> {
  const local = speechSidecar(config);
  if (local) {
    const audio = await sayLocally(text, config, local);
    // The Pi enforces its own payload ceiling, so oversized audio would be
    // rejected at the bridge; fall back rather than spend a round trip on it.
    if (audio && audio.pcm.length > 0 && audio.pcm.length <= MAX_TTS_BYTES) {
      return {
        base64: Buffer.from(pcm16ToWav(audio.pcm, audio.sampleRate)).toString("base64"),
        format: "wav",
        engine: "local",
        // The engine's own measurement. Reported alongside the caller's wall
        // clock so a slow synthesis can be attributed: a large gap between the
        // two is transport/queueing, not the model.
        engineMs: audio.synthesisMs,
      };
    }
    if (audio)
      console.warn("[mirror] local speech produced an out-of-bounds payload — hosted fallback");
    // A null result was already logged by synthesize(); the hosted path follows.
  }

  // Gemini Flash TTS via OpenRouter's /audio/speech (the OpenAI-compatible
  // TTS endpoint — the chat-completions audio shape is NOT supported for
  // dedicated TTS models). It reads the script it's given; it doesn't chat.
  // Output is raw PCM 24kHz/16-bit mono; wrap in a WAV header for <audio>.
  const model = mirrorConfig(config).tts_model || config.openrouter.default_audio_model;
  const voice = mirrorConfig(config).tts_voice || config.openrouter.default_audio_voice;
  try {
    const res = await fetch("https://openrouter.ai/api/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.keys.openrouter}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, input: text, voice, response_format: "pcm" }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`audio/speech provider returned HTTP ${res.status}`);
    }
    const pcm = new Uint8Array(await res.arrayBuffer());
    if (pcm.length === 0 || pcm.length > MAX_TTS_BYTES) {
      throw new Error("audio/speech returned an invalid payload size");
    }
    return {
      base64: Buffer.from(pcm16ToWav(pcm, 24_000)).toString("base64"),
      format: "wav",
      engine: "hosted",
    };
  } catch (err) {
    // Fallback: the chat-audio path with the configured default audio model
    // (verbatim-framed in generateAudio). Keeps the mirror talking if the
    // TTS endpoint or the Gemini preview model has an outage.
    console.warn(
      `[mirror] tts speech endpoint failed (${(err as Error).message}) — chat-audio fallback`,
    );
    const { bytes } = await generateAudio({
      apiKey: config.keys.openrouter,
      model: config.openrouter.default_audio_model,
      voice: config.openrouter.default_audio_voice,
      text,
      format: "pcm16",
    });
    if (bytes.length === 0 || bytes.length > MAX_TTS_BYTES) {
      throw new Error("chat-audio fallback returned an invalid payload size");
    }
    return {
      base64: Buffer.from(pcm16ToWav(bytes, 24_000)).toString("base64"),
      format: "wav",
      engine: "hosted",
    };
  }
}

function pcm16ToWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}
