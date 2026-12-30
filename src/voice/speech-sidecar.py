#!/usr/bin/env python3
"""Local speech for the mirror — synthesis and recognition — as a warm sidecar.

Both directions live in one process on purpose: one supervisor, one idle
unload. Recognition has its own thread, so it never waits behind synthesis.

WHISPER_MODEL picks the recognizer: "parakeet" (or a parakeet repository id)
for Parakeet on Metal, a faster-whisper size otherwise, "" for none.

    TTS  → {"id": "1", "text": "Good morning.", "voice": "af_heart", "speed": 1.0}
         ← {"id": "1", "ok": true, "pcm16": "<base64>", "rate": 24000, "ms": 358}

         A voice may be a blend of Kokoro's style vectors, weights summing to
         anything: "bm_daniel:0.7,am_michael:0.3".

         Text becomes misaki's phonemes (pronounce.py) before Kokoro sees it,
         with any pronunciations from the file named by KOKORO_PRONOUNCE. The
         boot line says which: {"id": "boot", ..., "g2p": "misaki" | "espeak"}.

    list → {"id": "3", "voices": true}
         ← {"id": "3", "ok": true, "voices": ["af_alloy", ...]}

    STT  → {"id": "2", "stt": true, "wav": "<base64>"}
         ← {"id": "2", "ok": true, "text": "what's the weather", "ms": 190,
            "queued_ms": 0, "audio_ms": 3100}

         ← {"id": "N", "ok": false, "error": "..."}

Requests are correlated by `id`; the parent may not assume responses arrive in
request order. Synthesized audio leaves as 24 kHz mono PCM16 — the same shape
OpenRouter's /audio/speech returns, so the caller wraps either in one WAV header
and the Pi cannot tell them apart.

Recognition loads at boot, unless it is switched off. KOKORO_LAZY=1 keeps
Kokoro out of memory until the first synthesis or voice listing request.

stdout carries only protocol lines. Everything diagnostic goes to stderr,
which the parent logs; onnxruntime and phonemizer both chatter there.
"""

from __future__ import annotations

import base64
import io
import json
import os
import queue
import sys
import threading
import time

# Import-time chatter from onnxruntime/phonemizer would corrupt the protocol if
# anything reached stdout, so keep the handle honest from the very first line.
_STDOUT = sys.stdout
sys.stdout = sys.stderr


def _emit(payload: dict) -> None:
    line = json.dumps(payload, separators=(",", ":")) + "\n"
    # Both threads answer on one pipe; a line must go out whole.
    with _EMIT_LOCK:
        _STDOUT.write(line)
        _STDOUT.flush()


def _log(message: str) -> None:
    print(f"[kokoro] {message}", file=sys.stderr, flush=True)


_PARAKEET = "mlx-community/parakeet-tdt-0.6b-v2"
_WHISPER = "base.en"
_PROMPT = "Voice commands to Edmund, a smart mirror assistant."
_RATE = 16_000
_LAZY_KOKORO = os.environ.get("KOKORO_LAZY") == "1"
_EMIT_LOCK = threading.Lock()


def _load_parakeet(name: str):
    """Parakeet TDT on Metal, the recognizer calls already use (transcriber.py).

    It takes no prompt. Only weights already on this Mac are used: a 2.5 GB
    download inside the boot would outlast it and take speech down as well.
    """
    repo = _PARAKEET if name == "parakeet" else name
    import numpy as np
    from huggingface_hub import try_to_load_from_cache

    weights = try_to_load_from_cache(repo, "model.safetensors")
    if not isinstance(weights, str):
        raise RuntimeError(f"{repo} is not downloaded")
    import mlx.core as mx
    from parakeet_mlx import from_pretrained
    from parakeet_mlx.audio import get_logmel

    model = from_pretrained(os.path.dirname(weights))
    # A second of silence either side keeps one-word replies from coming back empty.
    pad = np.zeros(_RATE, dtype=np.float32)

    def recognize(audio, prompt):
        padded = mx.array(np.concatenate([pad, audio, pad]))
        return model.generate(get_logmel(padded, model.preprocessor_config))[0].text.strip()

    recognize(pad, None)
    mx.set_cache_limit(256 * 1024 * 1024)
    if _LAZY_KOKORO:
        mx.clear_cache()  # Release the original weight buffers, as in transcriber.py.
    return recognize


def _load_whisper(size: str):
    from faster_whisper import WhisperModel

    model = WhisperModel(size, device="cpu", compute_type="int8")

    def recognize(audio, prompt):
        segments, _info = model.transcribe(
            audio,
            language="en",
            beam_size=1,
            initial_prompt=prompt,
            # Unbounded, unclear audio is decoded again at up to six rising
            # temperatures, and a repeating decode runs to 448 tokens each
            # time: seconds of silence in front of the person. One retry, and a
            # length no utterance reaches. No ban on repeats: it cuts "a timer
            # for five minutes and a timer for ten" short.
            temperature=[0.0, 0.4],
            best_of=1,
            max_new_tokens=128,
            without_timestamps=True,
        )
        return " ".join(segment.text for segment in segments).strip()

    return recognize


def _load_recognizer(name: str):
    """(recognize, engine name), or (None, "off"). A Parakeet that cannot load
    falls back to Whisper; without either, the caller uses the hosted path."""
    if not name:
        # Recognition switched off (a call's voice): nothing to load or report.
        return None, "off"
    started = time.perf_counter()
    if "parakeet" in name:
        try:
            recognize = _load_parakeet(name)
            _log(f"parakeet loaded in {time.perf_counter() - started:.2f}s")
            return recognize, "parakeet"
        except Exception as err:  # noqa: BLE001
            _log(f"parakeet unavailable ({err}); using whisper {_WHISPER}")
            name = _WHISPER
    try:
        recognize = _load_whisper(name)
        _log(f"whisper {name} loaded in {time.perf_counter() - started:.2f}s")
        return recognize, f"whisper-{name}"
    except Exception as err:  # noqa: BLE001
        _log(f"whisper unavailable ({err}); recognition will use the hosted path")
        return None, "off"


def _decode_audio(data: bytes):
    if _LAZY_KOKORO:
        # The Pi sends mono PCM16 at 16 kHz. Avoid importing all of
        # faster-whisper just to unpack the first WAV for Parakeet.
        import wave

        import numpy as np

        try:
            with wave.open(io.BytesIO(data)) as wav:
                if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, _RATE):
                    pcm = wav.readframes(wav.getnframes())
                    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        except (EOFError, wave.Error):
            pass

    from faster_whisper.audio import decode_audio

    return decode_audio(io.BytesIO(data), sampling_rate=_RATE)


def _handle_stt(recognize, request: dict, request_id: str, received: float) -> None:
    payload = request.get("wav")
    if not isinstance(payload, str) or not payload:
        _emit({"id": request_id, "ok": False, "error": "wav is required"})
        return
    if recognize is None:
        _emit({"id": request_id, "ok": False, "error": "recognition unavailable"})
        return

    began = time.perf_counter()
    try:
        data = base64.b64decode(payload, validate=True)
    except Exception:  # noqa: BLE001
        _emit({"id": request_id, "ok": False, "error": "wav is not valid base64"})
        return
    try:
        audio = _decode_audio(data)
        # An empty "prompt" in the request means no bias at all.
        text = recognize(audio, request.get("prompt", _PROMPT) or None)
    except Exception as err:  # noqa: BLE001
        _emit({"id": request_id, "ok": False, "error": f"transcription failed: {err}"})
        return
    _emit(
        {
            "id": request_id,
            "ok": True,
            "text": text,
            "ms": int((time.perf_counter() - began) * 1000),
            "queued_ms": int((began - received) * 1000),
            "audio_ms": int(len(audio) * 1000 / _RATE),
        }
    )


class _Recognition(threading.Thread):
    """Recognition on its own thread, so a recording never waits behind a
    sentence being spoken. The model is loaded and run on this one thread
    (MLX keeps its GPU stream per thread)."""

    def __init__(self, name: str) -> None:
        super().__init__(daemon=True)
        self.name_wanted = name
        self.engine = "off"
        self.requests: queue.Queue = queue.Queue()
        self.loaded = threading.Event()

    def run(self) -> None:
        recognize, self.engine = _load_recognizer(self.name_wanted)
        self.loaded.set()
        while True:
            item = self.requests.get()
            if item is None:
                return
            _handle_stt(recognize, *item)


def _read_requests(speech: queue.Queue, recognition: _Recognition) -> None:
    """Sort stdin into the two queues as it arrives. None ends both."""
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
                request_id = str(request.get("id", "unknown"))
            except (json.JSONDecodeError, AttributeError):
                _emit({"id": "unknown", "ok": False, "error": "malformed request"})
                continue
            if request.get("stt"):
                recognition.requests.put((request, request_id, time.perf_counter()))
            else:
                speech.put((request, request_id))
    finally:
        recognition.requests.put(None)
        speech.put(None)


def _style(kokoro, voice: str):
    """A voice name as is, or a blend ("a:0.7,b:0.3") as the weighted mean of
    their style vectors. A bad name raises, and the request fails cleanly."""
    if "," not in voice and ":" not in voice:
        return voice
    parts = []
    for part in voice.split(","):
        name, _, weight = part.strip().partition(":")
        parts.append((name.strip(), float(weight) if weight else 1.0))
    total = sum(weight for _, weight in parts)
    if total <= 0:
        raise ValueError(f"blend weights must be positive: {voice}")
    return sum(kokoro.get_voice_style(name) * (weight / total) for name, weight in parts)


def _load_kokoro():
    model_path = os.environ.get("KOKORO_MODEL")
    voices_path = os.environ.get("KOKORO_VOICES")
    if not model_path or not voices_path:
        raise RuntimeError("KOKORO_MODEL/KOKORO_VOICES are unset")
    for label, path in (("model", model_path), ("voices", voices_path)):
        if not os.path.isfile(path):
            raise RuntimeError(f"{label} not found at {path}")

    from kokoro_onnx import Kokoro
    from pronounce import load as load_g2p

    started = time.perf_counter()
    kokoro = Kokoro(model_path, voices_path)
    _log(f"loaded in {time.perf_counter() - started:.2f}s")

    # The phonemes Kokoro was trained on (pronounce.py), when misaki is
    # installed; otherwise kokoro-onnx phonemizes the text itself with espeak.
    g2p = load_g2p(os.environ.get("KOKORO_PRONOUNCE") or None, _log)

    def speak(text: str, voice, speed: float):
        phonemes = None
        if g2p is not None:
            try:
                phonemes = g2p(text)
            except Exception as err:  # noqa: BLE001 - one bad line must not cost the reply
                _log(f"g2p failed ({err}); espeak for this line")
        if phonemes:
            return kokoro.create(phonemes, voice=voice, speed=speed, is_phonemes=True)
        return kokoro.create(text, voice=voice, speed=speed, lang="en-us")

    return kokoro, speak, "misaki" if g2p else "espeak"


def main() -> int:
    # Load hearing and speech in parallel. With Phonon, hearing alone is
    # enough until a line actually needs the fallback.
    recognition = _Recognition(os.environ.get("WHISPER_MODEL", _WHISPER))
    recognition.start()
    warm_voice = os.environ.get("KOKORO_VOICE", "af_heart")
    kokoro = None
    g2p = "deferred"
    if not _LAZY_KOKORO:
        try:
            kokoro, speak, g2p = _load_kokoro()
            speak("Ready.", warm_voice, 1.0)
        except Exception as err:  # noqa: BLE001
            _emit({"id": "boot", "ok": False, "error": f"warmup failed: {err}"})
            return 2

    # The recognizer loads here rather than on the first utterance, where its
    # seconds would land between the person finishing and Edmund reacting. Not
    # fatal if it fails or drags: the hosted path still covers recognition.
    recognition.loaded.wait(10)

    _emit(
        {
            "id": "boot",
            "ok": True,
            "ready": True,
            "g2p": g2p,
            "stt": recognition.engine,
        }
    )

    requests: queue.Queue = queue.Queue()
    threading.Thread(target=_read_requests, args=(requests, recognition), daemon=True).start()
    while True:
        item = requests.get()
        if item is None:
            break
        request, request_id = item
        if request.get("ping"):
            _emit({"id": request_id, "ok": True, "pong": True})
            continue

        text = request.get("text")
        if not request.get("voices") and (not isinstance(text, str) or not text.strip()):
            _emit({"id": request_id, "ok": False, "error": "text is required"})
            continue

        if kokoro is None:
            try:
                kokoro, speak, g2p = _load_kokoro()
                _log(f"fallback ready phonemes={g2p}")
            except Exception as err:  # noqa: BLE001 — keep hearing even if speech is broken
                _emit({"id": request_id, "ok": False, "error": f"model load failed: {err}"})
                continue
        if request.get("voices"):
            _emit({"id": request_id, "ok": True, "voices": sorted(kokoro.get_voices())})
            continue

        voice = request.get("voice") or warm_voice
        speed = request.get("speed", 1.0)
        try:
            speed = min(2.0, max(0.5, float(speed)))
        except (TypeError, ValueError):
            speed = 1.0

        began = time.perf_counter()
        try:
            samples, rate = speak(text, _style(kokoro, voice), speed)
        except Exception as err:  # noqa: BLE001 — a bad voice must not kill the sidecar
            _emit({"id": request_id, "ok": False, "error": f"synthesis failed: {err}"})
            continue

        # float32 [-1, 1] → PCM16 LE. Clip first: the vocoder can overshoot
        # unity on sibilants, and a wrapped int16 is an audible click.
        import numpy as np

        clipped = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
        pcm16 = (clipped * 32767.0).astype("<i2").tobytes()
        _emit(
            {
                "id": request_id,
                "ok": True,
                "pcm16": base64.b64encode(pcm16).decode("ascii"),
                "rate": int(rate),
                "ms": int((time.perf_counter() - began) * 1000),
            }
        )

    recognition.join(10)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
    except BrokenPipeError:
        # The parent went away; nothing left to serve.
        sys.exit(0)
