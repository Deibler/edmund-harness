/**
 * What a person actually said, decided from a transcript alone.
 *
 * Everything here is a pure function of one string. The orchestrator owns the
 * conversation's state machine and consults these to answer four questions
 * about a capture: was it addressed to Edmund, was it Edmund's own voice
 * coming back, where does the name end and the request begin, and does the
 * request mean "go away" or "stop".
 *
 * They live together because they share one vocabulary — the wake words, and
 * the specific ways a transcriber mangles them — and drifting copies of that
 * list in four places is how a mirror ends up answering to "human".
 */

/**
 * Content words for echo comparison. Filler and function words are dropped:
 * they appear in nearly every sentence, so keeping them would make unrelated
 * speech look like an echo.
 */
const ECHO_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "his",
  "i",
  "in",
  "is",
  "it",
  "its",
  "just",
  "me",
  "my",
  "of",
  "on",
  "or",
  "she",
  "so",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "they",
  "this",
  "to",
  "up",
  "was",
  "we",
  "were",
  "what",
  "when",
  "which",
  "with",
  "you",
  "your",
]);

export function echoWords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !ECHO_STOP_WORDS.has(word));
  return new Set(words);
}

/**
 * Does this utterance actually address Edmund by name?
 *
 * Only consulted to decide whether speech heard DURING playback is a real
 * interruption. Matches the same mishearings stripInvocation() tolerates, since
 * both are looking at the same recognizer's output, and looks anywhere in the
 * line — "stop, Edmund" is as much an interruption as "Edmund, stop".
 */
export function mentionsInvocation(transcript: string): boolean {
  return /\b(edmund|edmond|edmunds|edmonds|edmont|edman|admund|admit)\b/i.test(transcript);
}

/**
 * Was this capture addressed to Edmund at all?
 *
 * COMPENSATING CONTROL — delete this when the Pi runs a real wake model.
 *
 * Verifying a wake by string-matching a transcript is not how wake words are
 * done, and a curated list of mishearings compared by edit distance is a
 * heuristic pile, not a design. It exists because the detector upstream of it
 * emits no confidence at all: the Pi decodes a general ASR model against a
 * grammar whose whole vocabulary is the wake words plus "[unk]", and reads its
 * PARTIAL hypotheses, so there is no number available to threshold. This is
 * the only place left to make the decision.
 *
 * The replacement is a model trained on the phrase with negative training
 * against ambient speech, emitting a calibrated per-frame score tuned to a
 * false-accepts-per-hour target, with VAD gating and a voice-specific verifier
 * behind it. At that point verification is a number and everything below —
 * the stems, the greetings, the edit distance — goes away rather than being
 * maintained. Do not extend it in the meantime; add training data instead.
 *
 * `mentionsInvocation` is a fixed list of mishearings, which is the right
 * shape for deciding whether speech during playback was an interruption — it
 * only has to be right often enough. This one decides whether a turn happens
 * at all, so a miss silently swallows a real request, and it has to tolerate a
 * transcriber writing an uncommon name however it likes.
 *
 * Fuzziness is confined to the opening word. The wake word sits in the
 * pre-roll at the very start of a wake capture, so nothing is given up by
 * refusing to be generous about a word further into a sentence — and being
 * generous there is exactly what would let ordinary room speech back through.
 * "he's the admin on that account" and "just admit you were wrong" both reach
 * the mirror from a kitchen, and neither is addressed to it.
 */
export function addressesEdmund(transcript: string): boolean {
  if (NAME_ANYWHERE.test(transcript)) return true;
  let tokens = transcript
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (tokens[0] !== undefined && GREETINGS.has(tokens[0])) tokens = tokens.slice(1);
  const [first, second] = tokens;
  if (first === undefined) return false;
  if (LEADING_ONLY.has(first) || nearInvocation(first)) return true;
  // Recognizers split the name as often as they run it together, and the Pi's
  // own wake list already carries "ed mund" for that reason.
  return second !== undefined && nearInvocation(first + second);
}

/**
 * The one thing allowed in front of the name, matching the single optional
 * prefix `stripInvocation` already tolerates.
 */
const GREETINGS = new Set(["hey", "hi", "hello", "ok", "okay", "yo", "um", "uh"]);

/**
 * Spellings unambiguous enough to count anywhere in a line, so that "that's
 * enough, Edmund" is an address. `mentionsInvocation` also carries "admit",
 * which is right for its job — mistaking his own bleed for an interruption
 * costs nothing — and wrong for this one, where "just admit you were wrong"
 * would open a turn from across the kitchen.
 */
const NAME_ANYWHERE = /\b(edmund|edmond|edmunds|edmonds|edmont|edman|admund)\b/i;

/** The whole name, in any spelling a transcriber gives it. */
export function saysName(transcript: string): boolean {
  return NAME_ANYWHERE.test(transcript);
}

const SMALL =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const TENS = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const SCALES = [
  [1_000_000, "million"],
  [1_000, "thousand"],
  [100, "hundred"],
] as const;

/** English cardinal numbers, so a digit in either transcript has its spoken weight. */
function cardinal(n: number): string[] {
  if (n < 20) return [SMALL[n]!];
  for (const [unit, name] of SCALES) {
    if (n >= unit) {
      const head = [...cardinal(Math.floor(n / unit)), name];
      return n % unit ? head.concat(cardinal(n % unit)) : head;
    }
  }
  const tens = TENS[Math.floor(n / 10)]!;
  return n % 10 ? [tens, SMALL[n % 10]!] : [tens];
}

function playbackWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function spokenNumbers(words: string[]): string[] {
  return words.flatMap((word) => (/^\d{1,9}$/.test(word) ? cardinal(Number(word)) : word));
}

/** Four words must be an exact run. From five on, allow one misheard word in five. */
export function matchesPlayback(heard: string, said: string): boolean {
  const words = playbackWords(heard);
  if (words.length < 4) return false;
  const line = playbackWords(said);
  if (words.length === 4) {
    return ` ${line.join(" ")} `.includes(` ${words.join(" ")} `);
  }
  // Longest common subsequence. A word in the line can only match once,
  // and a bad first word must not throw off the rest of the alignment.
  const input = spokenNumbers(words);
  const output = spokenNumbers(line);
  const needed = Math.ceil((4 * input.length) / 5);
  if (output.length < needed) return false;
  const row = new Uint32Array(input.length + 1);
  for (const word of output) {
    let diagonal = 0;
    for (let i = 1; i <= input.length; i++) {
      const above = row[i]!;
      row[i] = input[i - 1] === word ? diagonal + 1 : Math.max(above, row[i - 1]!);
      diagonal = above;
    }
    if (row[input.length]! >= needed) return true;
  }
  return false;
}

/**
 * Real words that are also observed mishearings. Only ever the opening of a
 * capture, where the wake word actually is; elsewhere they are just English.
 */
const LEADING_ONLY = new Set(["admit"]);

/**
 * How the name comes back from a transcriber, as sound rather than spelling.
 *
 * The budget is keyed to the STEM, not to the token: one edit on a five-letter
 * stem, two on a six. A flat two would take "human" and "woman" for "edman".
 */
const INVOCATION_STEMS = ["edmund", "edmond", "admund", "edman"];

function nearInvocation(token: string): boolean {
  if (token.length < 4) return false;
  return INVOCATION_STEMS.some((stem) => editDistance(token, stem) <= (stem.length >= 6 ? 2 : 1));
}

/** Levenshtein, one row plus a carried diagonal. Both operands are one word. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j] ?? 0;
      const left = row[j - 1] ?? 0;
      row[j] = Math.min(above + 1, left + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = above;
    }
  }
  return row[b.length] ?? 0;
}

export function stripInvocation(transcript: string): string {
  return transcript
    .replace(
      /^[^a-z0-9]*(hey|ok|okay|hi|yo|[ajk]\.)?[\s,]*(edmunds|edmonds|edmont|edmund|edmond|edman|admund|admit)\b[.,!?\s]*/i,
      "",
    )
    .trim();
}

const CONVERSATION_EXITS = new Set([
  "all done",
  "bye",
  "bye bye",
  "bye for now",
  "catch you later",
  "done",
  "done for now",
  "end conversation",
  "end listening",
  "end the conversation",
  "good bye",
  "good bye for now",
  "good night",
  "goodbye",
  "goodbye for now",
  "im done",
  "never mind",
  "nevermind",
  "no thank you",
  "no thanks",
  "see you later",
  "see ya",
  "talk to you later",
  "thank you",
  "thank you for now",
  "thanks",
  "thanks for now",
  "that is all",
  "that is all for now",
  "that is it",
  "that is it for now",
  "that will be all",
  "thats all",
  "thats all for now",
  "thats it",
  "thats it for now",
  "thatll be all",
  "we are done",
  "we are all done",
  "were done",
  "were all done",
  "you can stop listening",
]);

/** Says it will look: what follows the verb is what it will look at. */
const WILL_LOOK =
  "(?:let me (?:find out|check|look|see|pull|get|take a look)|i(?:'|’)?ll (?:find out|check|look|get|pull|see|take a look))\\b[^.?!]{0,60}";
/** Asks them to wait, and nothing else: "Looking like rain." is an answer. */
const WAIT =
  "(?:(?:just )?(?:one|a) (?:sec|second|moment)|give me a (?:sec|second|moment|minute)|checking|looking|working on it|hang on|hold on)(?: please| for you)?";
const PROMISE = new RegExp(
  `^(?:(?:ok|okay|sure|alright|yes|yeah|hmm)[,.!]?\\s+)?(?:${WILL_LOOK}|${WAIT})[.!…]*$`,
  "i",
);

/** "Let me find out.": one line saying the answer is coming, and no answer in it. */
export function isPromise(text: string): boolean {
  return PROMISE.test(text.trim());
}

/** The ordinary ways of saying "quiet". */
const STOP_WORDS =
  "(?:you can )?stop(?: it| that| now| talking| working)?|thats enough|enough|quiet|be quiet|shush|hush|shut up|cancel(?: that| it)?|kill it|scratch that|never ?mind(?: that| it)?|forget (?:it|that|about it)";
/** One or more of them and nothing else, so "stop the timer" stays a request. */
const HARD_STOP = new RegExp(`^(?:(?:${STOP_WORDS})(?: |$))+$`);
/** What may stand around one: the name, "please", "no", "hey". */
const AROUND_A_STOP =
  /\b(?:hey|hay|hi|ok|okay|alright|well|please|thanks|thank you|i said|no|nah|oh|actually|wait|just|edmunds|edmonds|edmont|edmund|edmond|edman|admund)\b/g;

/** "Wait" by itself, with or without the name: quiet for a moment, not stop. */
export function saysWait(transcript: string): boolean {
  const said = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(
      /\b(?:hey|hay|ok|okay|no|oh|please|edmunds|edmonds|edmont|edmund|edmond|edman|admund)\b/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  return /^wait(?: wait)*(?: (?:a|one) (?:sec|second|minute|moment))?$/.test(said);
}

/** "Never mind the weather, show the radar": one thing called off, another asked. */
export function callsItOff(transcript: string): boolean {
  return /^(?:(?:no|oh|actually|wait|ok|okay)[\s,]+)*(?:never ?mind|(?:forget (?:it|that)|scratch that|cancel that|stop(?: that)?)\s*[.,!])/i.test(
    transcript.trim(),
  );
}

/** "Show me tomorrow instead": what is being said about the old one is stale. */
export function changesIt(transcript: string): boolean {
  return /\binstead\b|^(?:no[\s,]+)?(?:actually\b|i meant\b|not that\b)|^no[\s,]+i (?:meant|said)\b/i.test(
    transcript.trim(),
  );
}

export function conversationIntent(transcript: string): "bye" | "stop" | "message" {
  const normalized = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(?:ok|okay|alright|all right|well|please)\s+/, "")
    .replace(/\s+(?:please\s+)?(?:edmunds|edmonds|edmont|edmund|edmond|edman|admund)$/, "")
    .replace(/\s+please$/, "")
    .trim();
  const bare = normalized
    .replace(AROUND_A_STOP, " ")
    .replace(/^\s*(?:eh|uh|um|hmm)\b/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (HARD_STOP.test(bare)) return "stop";
  if (CONVERSATION_EXITS.has(normalized) || isFarewell(normalized)) return "bye";
  return "message";
}

/** Phrases that end a conversation on their own. */
const CLOSERS =
  /\b(?:thanks(?: a lot| so much| very much| again)?|thank you(?: so much| very much| again)?|bye(?: bye)?|goodbye|good night|goodnight|night night|see (?:you|ya)(?: later| tomorrow| soon)?|talk (?:to you )?(?:later|soon)|(?:that is|thats|that was|thatll be) (?:all|it|everything)(?: i (?:need|needed))?|nothing else|(?:i am|im|we are|were) (?:good|all set|all done|done|finished|set)|have a (?:good |nice |great )?(?:one|night|day)|all set|never ?mind|you can (?:go|stop listening)(?: now)?)\b/g;
/** Words that may sit beside a closer without changing what was said. */
const CLOSER_FILLER = new Set(
  "ok okay alright right well great cool perfect awesome nice good no nope nah yeah yep then now for i we that is all the very much so again really appreciate it cheers edmund edmond edman admund please".split(
    " ",
  ),
);

/** A goodbye in ordinary words: at least one closer, and nothing but filler around it. */
function isFarewell(normalized: string): boolean {
  const rest = normalized.replace(CLOSERS, " ");
  if (rest === normalized) return false;
  return rest.split(/\s+/).every((word) => word === "" || CLOSER_FILLER.has(word));
}

/*
 * What the words of a scored wake must be. The screen's score alone is not
 * enough: talk and television near the mirror trip the listener too.
 */
/** How the name comes back; any of these near the start is answered. */
export const WAKE_NAMES = new Set(
  "edmund edmunds edmond edmonds edmont edman admund edwin admin ed adman admon admond esmond anman yadman edgeman eggman".split(
    " ",
  ),
);
/** The ones nothing else is heard as. */
const CLEAR_NAMES = new Set("edmund edmunds edmond edmonds edmont edman admund".split(" "));
const WAKE_NAME_WITHIN_WORDS = 8;
/** After one of these, early on, any word starting "ed" or "ad" is the name. */
const WAKE_GREETINGS = new Set(["hey", "hay", "hi", "say", "okay", "ok"]);
/** What a question or a request opens with. */
const WAKE_ASKING = new Set(
  "what whats how hows when whens where wheres who whos why which is are can could will would do does did should set show turn play stop add remind tell say start put give open make cancel you youre keep let lets please find look check read any".split(
    " ",
  ),
);
/** Openings the name comes back as when one of the next two words is asking. */
const WAKE_OPENINGS = new Set(["hey", "hay", "hi", "say", "add", "amen", "a", "an", "in"]);
/** An opening word the name is heard as, and that people also say all the time. */
const WAKE_MISHEARINGS = new Set(["hey", "hay", "hi", "say", "add", "amen", "and"]);
/** Scores needed where the words alone do not settle it. */
const WAKE_BARS = {
  /** The recording opens with a mishearing. */
  mishearing: 0.8,
  /** No words came back: keep listening, as after the name alone. */
  silence: 0.9,
  /** Words that match nothing: one quiet line on the glass. */
  quietLine: 0.95,
};

/** `echo`: the mirror's own voice by the look of it, turned away without a mark. */
export type WakeVerdict = "answer" | "listen" | "ask" | "drop" | "echo";

/**
 * What to do with a scored wake's recording. `again`: it follows one that was
 * just turned away, so someone is repeating themselves. `overOwnVoice`: the
 * mirror was speaking, or had just stopped, when the listener heard it.
 */
const TO_THE_MIRROR =
  /^(?:(?:set|start) (?:(?!timer\b)\w+ ){0,4}timer\b|(?:add|put) (?:\w+ ){1,8}?(?:to|on) (?:the |my |our )?(?:\w+ )?list\b|show me\b|turn (?:that|it) off\b|take (?:that|it) down\b|play\b|remind me\b|what time is it\b|(?:whats|what is) (?:the weather|for dinner)\b|how cold is it\b)/;

/**
 * The words of a scored wake, judged. `letThrough` hears the name of a rule
 * only when that rule is why a request the words alone would lose is answered.
 */
export function wakeVerdict(
  transcript: string,
  score: number,
  again: boolean,
  overOwnVoice = false,
  letThrough: (rule: "second_wake" | "opener") => void = () => {},
): WakeVerdict {
  const verdict = byName(transcript, score, again, overOwnVoice);
  if (verdict !== "drop" && verdict !== "ask") return verdict;
  const words = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return verdict;
  // Nobody says it twice by accident. What people say to a mirror and rarely to
  // each other is for it too, the name lost or not.
  const rule = again
    ? "second_wake"
    : [0, 1, 2].some((skipped) => TO_THE_MIRROR.test(words.slice(skipped).join(" ")))
      ? "opener"
      : null;
  if (!rule) return verdict;
  letThrough(rule);
  return "answer";
}

function byName(
  transcript: string,
  score: number,
  again: boolean,
  overOwnVoice: boolean,
): WakeVerdict {
  const words = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return again || score >= WAKE_BARS.silence ? "listen" : "drop";
  // Nothing but "and" holds no question: as after the name alone. One on its
  // own is held to the mishearing bar.
  if (words.every((word) => word === "and")) {
    return words.length > 1 || again || score >= WAKE_BARS.mishearing ? "listen" : "drop";
  }
  // Its own "And you can ..." comes back through the microphone, and no score
  // tells it from a person. Only a clear name cuts in on that: the loose ones
  // are words its own answers hold.
  const early = words.slice(0, WAKE_NAME_WITHIN_WORDS);
  const afterAnd = words.find((word) => word !== "and");
  if (
    overOwnVoice &&
    words[0] === "and" &&
    (afterAnd === "you" || afterAnd === "youre") &&
    !early.some((word) => CLEAR_NAMES.has(word))
  ) {
    return "echo";
  }
  const named = early.some((word) => WAKE_NAMES.has(word));
  const greeted = [0, 1].some(
    (i) => WAKE_GREETINGS.has(words[i] ?? "") && /^(ed|ad)/.test(words[i + 1] ?? ""),
  );
  if (named || greeted) return "answer";
  // "Hey Edmund" often comes back as "And", or as another short opening. With a
  // question or a command straight after, any score will do.
  const [first, second = "", third = ""] = words;
  if (first === "and" && (second === "and" || WAKE_ASKING.has(second))) return "answer";
  if (WAKE_OPENINGS.has(first!) && (WAKE_ASKING.has(second) || WAKE_ASKING.has(third))) {
    return "answer";
  }
  if (WAKE_MISHEARINGS.has(words[0]!)) {
    return again || score >= WAKE_BARS.mishearing ? "answer" : "drop";
  }
  return score >= WAKE_BARS.quietLine ? "ask" : "drop";
}

/** For an unsure wake: the recording's first words must be the name itself. */
export function opensWithName(transcript: string): boolean {
  return /^[^a-z0-9]*(?:(?:hey|ok|okay|hi|hello|yo|[ajk]\.)[\s,]+)?(?:edmunds|edmonds|edmont|edmund|edmond|edman|admund)\b(?!['’]s\b)/i.test(
    transcript,
  );
}
