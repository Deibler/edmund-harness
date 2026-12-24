/**
 * Whether a text names a thing that is known by a short name: something
 * settled (`src/persona/settled.ts`), a topic (`src/topics/`). By the words
 * of the name and not by likeness: the comment on `matchNamed` has the
 * measurement.
 */

const STOP = new Set(
  (
    "a an the and or of to in on for with by at from as is are was were be been it its this that " +
    "these those not no my your his her their our me you he she they we them him us do does did " +
    "done have has had will would can could should may might must about into over under again " +
    "more most very just also than then when what which who how why all any some each other own " +
    "same so too only out up off new old one two " +
    // What an apostrophe leaves behind: it's, don't, I'd, we'll, they're, I've, I'm.
    "i s t d ll re ve m"
  ).split(" "),
);

/** Lowercase, with identifier separators opened up, so `prop_dead_crane01` reads as words. */
function wordsOf(text: string): string[] {
  return (
    text
      // A possessive does not name variant S. In "plan a trip" the
      // lowercase article also cannot supply the identifier in Plan A.
      .replace(/['’](?:s|t|d|ll|re|ve|m)\b/gi, "")
      .replace(/\ba(?=\s+([a-zA-Z]+))/g, (a, next: string) =>
        STOP.has(next.toLowerCase()) ? a : "an",
      )
      .toLowerCase()
      .replace(/\b(?:number|no\.?)\s+(?=\d)/g, "")
      .replace(/[_\-./\\]+/g, " ")
      // `crane01` is a name and a number; `5th` and `3d` are one word.
      .replace(/([a-z])(\d)/g, "$1 $2")
      .match(/[a-z0-9]+/g) ?? []
  );
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(s|x|z|ch|sh)es$/.test(word))
    return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * The words of a name that carry it: no stop words, stemmed. A single
 * character counts ("plan b", "phase 2"): dropping those made every numbered
 * thing one name.
 */
const VARIANT_LABEL =
  /^(?:plan|phase|option|version|variant|choice|route|room|part|step|stage|test|model|type|section|team|group|hall|gate|lot|lead|project)$/;
export function keyTerms(about: string): string[] {
  return nameTerms(about, false);
}

// Bind a number or letter to its label before deduplicating words.
// "phase 2 stage 3" must stay distinct from "phase 3 stage 2", and
// "phase 2 and phase 3" must require both phases.
function nameTerms(about: string, bind: boolean): string[] {
  const words = wordsOf(about);
  const terms = new Set<string>();
  for (const [i, word] of words.entries()) {
    const pair = variant(words[i - 1], word);
    if (pair && bind) terms.add(pair);
    else if (pair || !STOP.has(word)) terms.add(stem(word));
  }
  return [...terms];
}

function variant(label: string | undefined, word: string): string | undefined {
  return label && VARIANT_LABEL.test(label) && isIdentifier(word) ? `${label}:${word}` : undefined;
}

/** Two names are the same thing when their key terms are. */
export function aboutKey(about: string): string {
  return nameTerms(about, true).sort().join(" ");
}

/** How far apart, in words, the terms of a several-word name may sit. */
const MATCH_WINDOW_WORDS = 12;
/** A name of this many key terms or more is named by all but one of them. */
const LONG_NAME_TERMS = 4;

/** How many of a name's key terms a text has to have, close together, to name it. */
export function termsNeeded(terms: number): number {
  return terms >= LONG_NAME_TERMS ? terms - 1 : terms;
}

/**
 * The things a text names, in the order given: the key terms of a name
 * present within a dozen words of each other. Every term for a name of up to three; all but
 * one for a longer name, because names written by a model run long and their
 * last word is often the kind of thing it is ("… video", "… fix"), which a
 * later mention leaves out.
 *
 * Replayed on 2026-12-14 over two weeks of one conversation (437 tool calls,
 * 299 incoming messages) with 296 entries made from its older notes: a note
 * on 8 calls and 4 messages, about one in a hundred, each about the thing
 * the entry settled. With every term required of every name it was 6 and 4.
 */
export function matchNamed<T>(
  things: readonly T[],
  nameOf: (thing: T) => string,
  text: string,
): T[] {
  if (things.length === 0 || !text) return [];
  const words = wordsOf(text);
  if (words.length === 0) return [];
  const positions = new Map<string, number[]>();
  const add = (term: string, i: number) => {
    const list = positions.get(term);
    if (list) list.push(i);
    else positions.set(term, [i]);
  };
  for (const [i, word] of words.entries()) {
    add(stem(word), i);
    const pair = variant(words[i - 1], word);
    if (pair) add(pair, i);
  }
  const hits: T[] = [];
  for (const thing of things) {
    const terms = nameTerms(nameOf(thing), true);
    if (terms.length === 0) continue;
    const need = termsNeeded(terms.length);
    const found = terms.filter((t) => positions.has(t));
    if (found.length < need) continue;
    // Omission is for a descriptive word, never a version or variant.
    const identifiers = terms.filter(isIdentifier);
    if (identifiers.some((term) => !positions.has(term))) continue;
    if (need === 1 || closeTogether(found, positions, need, MATCH_WINDOW_WORDS, identifiers.length))
      hits.push(thing);
  }
  return hits;
}

function isIdentifier(term: string): boolean {
  return /[\d:]/.test(term) || term.length === 1 || term === "one" || term === "two";
}

/** Whether some stretch of `span` words holds `need` different terms. */
function closeTogether(
  terms: string[],
  positions: Map<string, number[]>,
  need: number,
  span: number,
  requiredIds: number,
): boolean {
  const marks: [number, number][] = [];
  for (const [t, term] of terms.entries())
    for (const at of positions.get(term)!) marks.push([at, t]);
  marks.sort((a, b) => a[0] - b[0]);
  const inWindow = new Array<number>(terms.length).fill(0);
  let distinct = 0;
  let identifiers = 0;
  let from = 0;
  for (const [at, t] of marks) {
    if (inWindow[t]! === 0) {
      distinct += 1;
      if (isIdentifier(terms[t]!)) identifiers++;
    }
    inWindow[t]! += 1;
    while (at - marks[from]![0] > span) {
      const gone = marks[from]![1];
      inWindow[gone]! -= 1;
      if (inWindow[gone] === 0) {
        distinct -= 1;
        if (isIdentifier(terms[gone]!)) identifiers--;
      }
      from += 1;
    }
    if (distinct >= need && identifiers === requiredIds) return true;
  }
  return false;
}

/**
 * What someone calls a thing is often a word or two of its name. The closest
 * kind of match only: its whole name, then words of it, then what else is
 * known of it.
 */
export function findCalled<T>(
  items: readonly T[],
  called: string,
  nameOf: (item: T) => string,
  everythingOf: (item: T) => string = nameOf,
): T[] {
  const wanted = keyTerms(called);
  if (wanted.length === 0) return [];
  const has = (text: string) => {
    const terms = new Set(keyTerms(text));
    return wanted.every((term) => terms.has(term));
  };
  const tries: Array<() => T[]> = [
    () => items.filter((i) => nameOf(i).toLowerCase() === called.trim().toLowerCase()),
    () => items.filter((i) => has(nameOf(i))),
    () => matchNamed(items, nameOf, called),
    () => items.filter((i) => has(everythingOf(i))),
  ];
  for (const look of tries) {
    const found = look();
    if (found.length > 0) return found;
  }
  return [];
}
