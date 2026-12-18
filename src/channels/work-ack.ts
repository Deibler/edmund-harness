import { log } from "../util/log.ts";

// The model normally acknowledges a substantial task in its own words
// before starting. This fallback is deliberately narrower. It must never
// turn private commentary, a greeting or a slow casual answer into a text.
const WORK_REQUEST =
  /^(?:(?:hey|hi|edmund|please|pls|can|could|would|will|you|u|help|me)[\s,!?.]+)*(?:make(?!\s+sure\b)|create|edit|design|draw|build|generate|render|illustrate|animate|redesign|resize|review|research|investigate|analy[sz]e|put together)\b/i;
const QUIET =
  /\b(?:no (?:need to|updates?|texts?|repl(?:y|ies)|messages?|acknowledg\w*)|(?:don't|do not|dont|never) (?:send|reply|text|respond|message|acknowledge)|silently|quietly|just (?:send|give|show)|only (?:send|reply|respond))\b/i;

export function needsWorkAck(text: string): boolean {
  const request = text.replaceAll("\uFFFC", " ").replaceAll("’", "'").trim();
  return WORK_REQUEST.test(request) && !QUIET.test(request);
}

/** Only an active tool-using turn may get the fallback. End the wait
 * permanently on a visible text, an interruption or model completion. */
export function workAck(
  signal: AbortSignal,
  alreadySent: () => boolean,
  send: (text: string) => void,
  delayMs = 15_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    if (timer) clearTimeout(timer);
  };
  return {
    close,
    working() {
      if (closed || timer || signal.aborted) return;
      timer = setTimeout(() => {
        close();
        if (signal.aborted) return;
        try {
          if (!alreadySent()) send("I'm on it.");
        } catch (error) {
          // If delivery history is unavailable, keep waiting for the reply.
          log.warn("send", "skipping work acknowledgment", { error: String(error) });
        }
      }, delayMs);
      timer.unref?.();
    },
  };
}
