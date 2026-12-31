import {
  conversationIntent,
  matchesPlayback,
  saysName,
  saysWait,
  stripInvocation,
} from "./utterance.ts";

function words(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** A pause is reversible. Only the local recognizer gets this recording. */
export function interruption(
  heard: string,
  playing: string,
  closed: string | undefined,
): "resume" | "stop" | "listen" | "answer" {
  const line = words(heard);
  const called = closed === "called" || saysName(heard);
  // A second window marked continued contains fresh speech, even if the
  // recognizer still has no words for it. Silence takes the timeout path.
  if (!line) return closed === "continued" ? "stop" : "resume";
  // Short fragments of the playing line also count, including its own name.
  if (matchesPlayback(heard, playing) || ` ${words(playing)} `.includes(` ${line} `)) {
    return "resume";
  }
  const request = stripInvocation(heard);
  const bare = words(request);
  if (!bare || (called && /^(?:say|hi|hey|hello) [a-z]+$/.test(bare))) return "listen";
  if (
    saysWait(request) ||
    conversationIntent(request) === "stop" ||
    /^(?:no|nope|ok(?:ay)?(?: ok(?:ay)?)*)$/.test(bare)
  ) {
    return "stop";
  }
  if (/^(?:m+|m+ h+m+|m+h+m+|uh huh|h+m+|yeah|yep|yes|right|uh|um|ah|oh)$/.test(bare)) {
    return called ? "listen" : "resume";
  }
  // With no speech after the speaker drained, a garbled fragment of
  // overlap is too little to start a new request.
  if (closed === "overlap" && !called) return "resume";
  if (closed === "called" && !saysName(heard) && bare.split(" ").length <= 2) return "listen";
  return "answer";
}
