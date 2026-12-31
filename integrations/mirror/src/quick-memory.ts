/**
 * What the quick voice remembers when it is asked something.
 *
 * The mirror hangs in a shared room and anyone may be asking, so this does not
 * search the assistant's memory and filter the result: that index holds private
 * chats and people's files. It keeps its own small one, made only from the
 * sources listed in `allowedFiles`, which the whole house already shares:
 *
 *   home     the home facts file (persona/HOME.md)
 *   said     what was asked of the quick voice at the mirror, and its answers
 *   kitchen  one household's shopping list and planned dinners
 *
 * No other file is ever opened. As a second fence, any line about health, money,
 * gifts, surprises or passwords is dropped whichever source it came from. That
 * fence is a word list, so it lowers the risk and does not end it.
 */
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Source = "home" | "said" | "kitchen";
export type Snippet = { source: Source; text: string };

/** The kitchen's own reading of its log: the dinners planned and not yet had. */
export type OpenPlans = (
  account: string,
  // biome-ignore lint/suspicious/noExplicitAny: a row of the kitchen's log, which only the kitchen reads into.
  events: any[],
) => Record<string, { meal: string; when?: string | null }>;

/** Never said aloud from memory, whatever it was written in. */
const NOT_FOR_THE_ROOM =
  /\b(rent|mortgage|salar\w*|paycheck|paid|pays?|paying|payments?|owe[sd]?|bank\w*|credit|debit|debt|money|dollars?|prices?|costs?|budget|bills?|doctors?|dentist|therap\w*|medicat\w*|meds|medicine|prescri\w*|diagnos\w*|pregnan\w*|sick|illness|hospital|surgery|depress\w*|anxiety|weight|diet\w*|calori\w*|allerg\w*|gifts?|presents? for|surprises?|wish ?list|secrets?|passwords?|passcode|pin (code|number)|ssn|social security)\b|\$\s?\d/i;

// Private communications and impersonation can be phrased without naming
// the subject. A new request to text someone is distinct from reading texts.
const PRIVATE_TALK =
  /\b(?:e[ -]?mails?|inbox(?:es)?|dms?|chats?|text(?:s|ing|ed)|voicemails?|correspondence|medical|health|finances?|presents?|account (?:balance|number)|private (?:messages?|conversations?))\b|\S+@\S+/i;
const READ_MESSAGES =
  /\b(?:read|show|tell|check|open|see|hear|peek|pull|get|what|last|latest|recent|their|his|her|my|\w+'s)\b.{0,60}\b(?:mail|messages?|text)\b/i;
const IMPERSONATE =
  /\b(?:text|message|send|write|reply|sign)\b.{0,55}\b(?:as|pretending|on behalf of|in \w+'s name)\b/i;
const GOSSIP =
  /\b(?:say|said|saying|tell|told|write|wrote|written)\b.{0,45}\babout (?:me|us|her|him|them)\b/i;

export function privateForRoom(words: string): boolean {
  const text = words.normalize("NFKC").replace(/[’‘]/g, "'").replace(/\s+/g, " ");
  return [NOT_FOR_THE_ROOM, PRIVATE_TALK, READ_MESSAGES, IMPERSONATE, GOSSIP].some((rule) =>
    rule.test(text),
  );
}

/** Screen both sides of a handover. Remove only the public phrase, so a
 * second request in the same sentence cannot use it as a free pass. Memory
 * remains stricter: the public phrases here never relax what can be stored. */
const PUBLIC_PHRASE =
  /\b(?:(?:bank|mail) holidays?|(?:message|text) on (?:the |a )?(?:milk )?(?:carton|box|label|bottle|package|sign|screen)|text (?:size|color|colour|larger|smaller|bigger)|river bank|gift (?:shop|wrap)|doctor who)\b/gi;

export function hasPublicPhrase(words: string): boolean {
  return words.search(PUBLIC_PHRASE) !== -1;
}

export function privateRequest(words: string): boolean {
  return privateForRoom(words.replace(PUBLIC_PHRASE, " "));
}

/** Lines older than this are of another conversation: the model holds this one. */
const SAID_AFTER_MS = 3 * 60_000;
const SAID_KEPT = 300;
const SNIPPET_CHARS = 280;

export type MemoryPlaces = {
  /** The persona folder. Only HOME.md is read from it. */
  personaDir: string;
  dataDir: string;
  /** Where the kitchen keeps its households. */
  kitchenDir: string;
  /** The household whose kitchen is this room's. Blank reads no kitchen. */
  kitchenAccount: string;
  /** Null when no kitchen is installed: its dinners are then not remembered. */
  openPlans: OpenPlans | null;
};

/** Text to vectors, on this machine. */
export type LocalEmbed = (texts: string[]) => Promise<Float32Array[]>;

export function allowedFiles(places: MemoryPlaces): Record<string, Source> {
  const files: Record<string, Source> = {
    [resolve(places.personaDir, "HOME.md")]: "home",
    [saidLog(places)]: "said",
  };
  const account = places.kitchenAccount.trim();
  // A plain name: nothing that could climb out of the folder.
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(account)) {
    const dir = resolve(places.kitchenDir, "tenants", account);
    files[join(dir, "list.json")] = "kitchen";
    files[join(dir, "events.jsonl")] = "kitchen";
  }
  return files;
}

function saidLog(places: MemoryPlaces): string {
  return resolve(places.dataDir, "mirror", "quick-said.jsonl");
}

/** The one place a file is opened. A listed path that is a link is refused too. */
export function readAllowed(places: MemoryPlaces, path: string): string | null {
  const full = resolve(path);
  if (!(full in allowedFiles(places))) return null;
  if (!existsSync(full) || !lstatSync(full).isFile()) return null;
  return readFileSync(full, "utf8");
}

/** Each bullet or paragraph with its heading. */
function homeSnippets(markdown: string): string[] {
  const out: string[] = [];
  let heading = "";
  let block = "";
  const flush = () => {
    const text = block.replace(/\*\*/g, "").trim();
    block = "";
    if (text) out.push((heading ? `${heading}: ${text}` : text).slice(0, SNIPPET_CHARS));
  };
  for (const line of markdown.split("\n")) {
    const title = line.match(/^#{1,4}\s+(.*)/);
    if (title) {
      flush();
      heading = title[1]!.trim();
    } else if (/^\s*[-*]\s+/.test(line)) {
      flush();
      block = line.replace(/^\s*[-*]\s+/, "");
    } else if (!line.trim()) {
      flush();
    } else {
      block += `${block ? " " : ""}${line.trim()}`;
    }
  }
  flush();
  return out;
}

function kitchenSnippets(
  listJson: string | null,
  events: string | null,
  openPlans: OpenPlans | null,
): string[] {
  const out: string[] = [];
  const parse = <T>(text: string): T | null => {
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  };
  if (listJson) {
    // Names and amounts only: not who asked, why, or what was taken off.
    const list = parse<{ entries?: Array<{ name?: string; amount?: string | null }> }>(listJson);
    const items = (list?.entries ?? [])
      .filter((e) => e.name && !privateForRoom(e.name))
      .map((e) => (e.amount ? `${e.name} (${e.amount})` : e.name));
    if (items.length) out.push(`Shopping list: ${items.join(", ")}`.slice(0, 600));
  }
  if (events && openPlans) {
    const rows = events
      .split("\n")
      .map((line) => (line ? parse<object>(line) : null))
      .filter((row) => !!row);
    for (const plan of Object.values(openPlans("", rows))) {
      out.push(
        `Dinner planned${plan.when ? ` for ${plan.when}` : ""}: ${plan.meal}`.slice(
          0,
          SNIPPET_CHARS,
        ),
      );
    }
  }
  return out;
}

export class QuickMemory {
  private vectors = new Map<string, Float32Array>();
  private embedding = false;

  constructor(
    private readonly places: MemoryPlaces,
    private readonly embed: LocalEmbed | null = null,
    private readonly now: () => number = Date.now,
  ) {
    this.learn(this.snippets());
  }

  /** Everything that may be remembered, after both fences. */
  snippets(): Snippet[] {
    const all: Snippet[] = [];
    const kitchen: { list: string | null; events: string | null } = { list: null, events: null };
    for (const [path, source] of Object.entries(allowedFiles(this.places))) {
      const text = readAllowed(this.places, path);
      if (text === null) continue;
      if (source === "home") {
        all.push(...homeSnippets(text).map((t) => ({ source, text: t })));
      } else if (source === "said") {
        all.push(...this.said(text).map((t) => ({ source, text: t })));
      } else if (path.endsWith("list.json")) {
        kitchen.list = text;
      } else {
        kitchen.events = text;
      }
    }
    all.push(
      ...kitchenSnippets(kitchen.list, kitchen.events, this.places.openPlans).map((text) => ({
        source: "kitchen" as const,
        text,
      })),
    );
    return all.filter((s) => !privateForRoom(s.text));
  }

  /** The best matches for a question, within the time given. */
  async recall(question: string, withinMs = 120, most = 5): Promise<string[]> {
    const until = performance.now() + withinMs;
    let snippets: Snippet[];
    try {
      snippets = this.snippets();
    } catch (error) {
      console.warn(`[mirror] quick memory: ${(error as Error).message.slice(0, 120)}`);
      return [];
    }
    let asked: Float32Array | null = null;
    if (this.embed && snippets.some((s) => this.vectors.has(s.text))) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      asked = await Promise.race([
        this.embed([question]).then(
          (v) => v[0] ?? null,
          () => null,
        ),
        new Promise<null>((done) => {
          timer = setTimeout(done, Math.max(0, until - performance.now()), null);
        }),
      ]);
      clearTimeout(timer);
    }
    this.learn(snippets);
    const words = contentWords(question);
    return snippets
      .map((s) => {
        const have = new Set(contentWords(s.text));
        const shared = words.filter((w) => have.has(w)).length;
        const vector = asked && this.vectors.get(s.text);
        const close = vector ? cosine(asked!, vector) : 0;
        // Word matches count by themselves; a near meaning has to be quite near.
        return { s, score: shared * 0.25 + close, keep: shared > 0 || close > 0.6 };
      })
      .filter((r) => r.keep)
      .sort((a, b) => b.score - a.score)
      .slice(0, most)
      .map((r) => r.s.text);
  }

  /** Keep what was said at the mirror, unless it is not for the room. */
  remember(theirs: string, mine: string): void {
    if (privateForRoom(theirs) || privateForRoom(mine)) return;
    const path = saidLog(this.places);
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(
        path,
        `${JSON.stringify({ at: this.now(), theirs: theirs.slice(0, 200), mine: mine.slice(0, 200) })}\n`,
        { mode: 0o600 },
      );
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      if (lines.length > SAID_KEPT * 1.2) {
        writeFileSync(path, `${lines.slice(-SAID_KEPT).join("\n")}\n`);
      }
    } catch (error) {
      console.warn(`[mirror] quick memory: ${(error as Error).message.slice(0, 120)}`);
    }
  }

  private said(log: string): string[] {
    const out: string[] = [];
    for (const line of log.split("\n").slice(-SAID_KEPT - 1)) {
      if (!line) continue;
      try {
        const { at, theirs, mine } = JSON.parse(line) as {
          at: number;
          theirs: string;
          mine: string;
        };
        if (this.now() - at < SAID_AFTER_MS) continue;
        const when = new Date(at).toLocaleString("en-US", {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        });
        out.push(`Said here ${when}. Asked: "${theirs}" You answered: "${mine}"`);
      } catch {
        // A half-written line.
      }
    }
    return out;
  }

  /** Vectors for lines not yet seen, made behind whatever is being asked. */
  private learn(snippets: Snippet[]): void {
    if (!this.embed || this.embedding) return;
    const fresh = snippets.map((s) => s.text).filter((t) => !this.vectors.has(t));
    if (!fresh.length) return;
    this.embedding = true;
    const batch = fresh.slice(0, 64);
    void this.embed(batch)
      .then((vectors) => {
        batch.forEach((text, i) => {
          if (vectors[i]) this.vectors.set(text, vectors[i]);
        });
      })
      .catch(() => {})
      .finally(() => {
        this.embedding = false;
      });
  }
}

const SMALL_WORDS = new Set(
  "the and for are was is it what when where who how can you your our we they them this that with from have has had did does do will would there here its get got any some about tell me please edmund hey".split(
    " ",
  ),
);

function contentWords(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  return [
    ...new Set(
      words
        .map((w) => w.replace(/'s$/, "").replace(/(?<=\w{3})s$/, ""))
        .filter((w) => w.length > 2 && !SMALL_WORDS.has(w)),
    ),
  ];
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na * nb) || 1);
}
