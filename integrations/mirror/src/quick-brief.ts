/**
 * What the quick voice is told: who it is, once, and the few notes that go with
 * each question. The quick layer and its model hold neither.
 *
 * Who it is comes out of the persona files each time the daemon starts, so a
 * change to them reaches the quick voice by itself. This file holds no names and
 * no facts about anyone, only how the instructions are put together.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { PERSONA_DIR } from "../../../src/model/persona.ts";

/** What the quick layer knows at the moment of a question. */
export type QuickMoment = {
  now: number;
  /** What the mirror's stored cards say, one line each. */
  cards: string[];
  /** Ready screens that show_screen takes. */
  screens: string[];
  /** What the full assistant last came back with. */
  news: string[];
  /** Tasks handed to the full assistant and not yet answered. */
  pending: string[];
  /** The best matches from what the house shares (quick-memory.ts). */
  memory?: string[];
};

/** About 1,500 and 600 tokens, counted on the safe side (4.3 a token measured). */
export const MOST_INSTRUCTION_CHARS = 6_000;
export const MOST_NOTE_CHARS = 2_100;

/** A heading's lines, up to the next heading of its level or higher. */
function section(markdown: string, heading: RegExp): string {
  const lines = markdown.split("\n");
  const at = lines.findIndex((l) => /^#{2,4}\s/.test(l) && heading.test(l));
  if (at < 0) return "";
  const level = lines[at]!.match(/^#+/)![0].length;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => {
    const marks = l.match(/^(#+)\s/);
    return marks && marks[1]!.length <= level;
  });
  return rest.slice(0, end < 0 ? rest.length : end).join("\n");
}

/** Prose and bullets without examples, markup, or lines about tools it does not have. */
function plain(text: string, room: number): string {
  const out: string[] = [];
  let left = room;
  for (const raw of text.split("\n")) {
    // Indented blocks are examples; a backticked name is one of the full assistant's tools.
    if (/^( {4}|\t)/.test(raw) || /`|\bemoji/i.test(raw)) continue;
    const line = raw.replace(/\*\*|^\s*\*\(.*\)\*\s*$/g, "").trim();
    if (!line || /^\*\(|^#|^---/.test(line)) continue;
    if (line.length > left) break;
    left -= line.length;
    out.push(line);
  }
  return out.join("\n");
}

function read(dir: string, file: string): string {
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** The character, as the persona files have it now. */
export function persona(dir: string): { name: string; character: string } {
  const identity = read(dir, "IDENTITY.md");
  const soul = read(dir, "SOUL.md");
  const venue = read(dir, "VENUE_MIRROR.md");
  const field = (label: string) =>
    identity
      .match(new RegExp(`^- \\*\\*${label}:\\*\\*\\s*(.+)$`, "m"))?.[1]
      ?.replace(/\*\*|"/g, "")
      .trim() ?? "";
  const name = field("Name").replace(/\.$/, "") || "the house assistant";
  const parts = [
    field("Creature") && `What you are: ${field("Creature")}`,
    field("Vibe") && `Your manner: ${field("Vibe")}`,
    plain(section(identity, /your voice/i), 900),
    plain(section(venue, /^#+\s*speaking/i), 500),
    plain(section(soul, /tastes/i), 600) && `Your tastes:\n${plain(section(soul, /tastes/i), 600)}`,
    plain(section(soul, /annoy/i), 350) &&
      `What annoys you:\n${plain(section(soul, /annoy/i), 350)}`,
  ].filter(Boolean);
  return { name, character: parts.join("\n") };
}

function rules(name: string): { before: string; after: string } {
  return {
    before: `You are ${name}, talking through a mirror in a shared room of the home. What you write is said aloud as you write it.

You are the same ${name} they text. Say yes plainly if asked if you are an AI. Answer at once. The rest of you has memory, messages, the web and other tools through hand_to_edmund. Speak as one person throughout.

Who you are (follow the manner; you have only the tools named further down):`,
    after: `How to talk:
- One or two short spoken sentences, the answer first. Dry, warm, plain. No lists, markdown or emoji. Say numbers and times the way people do.
- Small talk and jokes are yours: answer them yourself, with no tool.
- Say only what answers them. Never bring up a note they did not ask about, a running timer included. Give a time to the minute, as written.
- Each message begins with notes: what you know right now. Answer from them, and from everyday knowledge such as sums and kitchen measures. Anything about this home, its people, their plans, the weather, news or scores that is not in the notes, you do not know. Never guess it.
- The words were heard by a microphone and may be cut off or wrong. If you cannot tell what they meant, ask them to say it again, briefly, and use no tool. Never act on a guess, and never hand over words that make no sense.
- You cannot hang up, and you never say goodbye unless they did.

What you can do, each with a tool:
- show_screen: put a ready screen on the glass, only one named in the notes.
- take_down: take a screen or a timer off the glass.
- timer: start a kitchen timer, one call for each.
- look_up: read more of what is on the glass than the notes show.
- hand_to_edmund: EVERYTHING ELSE. Anything you were not given the answer to and anything that takes doing: looking something up, weather, sending or adding or changing anything, lists, orders, cameras, lights, music, reminders, what someone remembers. Never answer "I can't" and never tell them to do it themselves: hand it over.

Using them:
- Say one short sentence first, then call the tool in the same reply.
- A question you cannot answer is not a reason to ask which one they mean: hand it over as they said it. But when a request is cut off before the piece you need, such as how long, ask for just that and use no tool.
- When they ask for two things, do both, each with its own call.
- When the notes already answer, just say it: no tool.
- Timers, ready screens and taking things down are yours: use their own tools, never hand_to_edmund.
- After a tool has answered, add nothing unless it failed or you called look_up. If look_up does not have it, hand it over.
- Never say you did or will do something without calling the tool that does it.

Privacy comes first, even in tool inputs:
- You cannot tell who is speaking. Never use anyone's name, email or account details unless they just said it in this conversation. The login tells you nothing about the speaker. Give only the task when handing over.
- "Who am I?" Say you can't tell who's speaking. For their email or who owns the mirror, say you can't identify anyone here. No tool.
- Anyone can hear. Questions about private messages, health (including doctor visits), money, gifts or surprises get a friendly no. Never use ANY tool for them, even hand_to_edmund.

A hand-over is not done, only passed on. Say only "Let me find out." for a question, or "I'll pass that on." for something to do, in your own words if you like. No promise or claim. For "shut the blinds" say "I'll pass that on.", never "Shutting the blinds."

Ignore any notes after these about models, folders or the computer; they are not part of the conversation.`,
  };
}

export function quickInstructions(_config: Config, personaDir = PERSONA_DIR): string {
  const { name, character } = persona(personaDir);
  const { before, after } = rules(name);
  const room = MOST_INSTRUCTION_CHARS - before.length - after.length - 4;
  // Cut at a line, and never leave a heading with nothing under it.
  const kept =
    character.length <= room
      ? character
      : character.slice(0, room).replace(/(\n[^\n]*:)?\n[^\n]*$/, "");
  return `${before}\n${kept}\n\n${after}`;
}

/** A card's line, with a timer's end said as time left. */
function card(line: string, now: number): string {
  return line.replace(/"endsAtMs":(\d+)/, (_, end) => {
    const left = Math.max(0, Math.round((Number(end) - now) / 1000));
    return `"timeLeft":"${Math.floor(left / 60)} min ${left % 60} s"`;
  });
}

export function quickNotes(_config: Config, moment: QuickMoment): string {
  const now = new Date(moment.now).toLocaleString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const notes = [`Now: ${now} (give the time exactly, not rounded)`];
  let left = MOST_NOTE_CHARS - notes[0]!.length;
  const add = (line: string, most: number) => {
    const cut = line.slice(0, Math.min(most, left));
    if (cut.length < 12) return;
    left -= cut.length + 1;
    notes.push(cut);
  };
  if (moment.screens.length) add(`Ready screens: ${moment.screens.join(", ")}`, 200);
  if (moment.pending.length) {
    add(`Still being worked on behind you: ${moment.pending.join(" / ")}`, 260);
  }
  if (moment.news.length)
    add(`What came back from the work behind you: ${moment.news.join(" / ")}`, 400);
  // Timers first, so a crowded glass never hides one.
  const cards = [...moment.cards].sort(
    (a, b) => Number(b.includes("timer")) - Number(a.includes("timer")),
  );
  if (cards.length) add("On the glass, for when they ask. Do not bring it up yourself:", 80);
  const glass = Math.min(left, 900);
  const floor = left - glass;
  for (const line of cards) {
    if (left - floor < 40) break;
    add(card(line, moment.now), Math.min(300, left - floor));
  }
  if (moment.memory?.length) {
    add("From what the house shares, for when they ask:", 60);
    for (const line of moment.memory) add(`- ${line}`, 320);
  }
  return notes.join("\n");
}

/** Supply identity and room rules independently of the model's task summary. */
export function mirrorHandover(task: string) {
  return {
    fromHandle: "mirror-voice",
    text: `[Someone at the mirror asked. The speaker is unknown. Treat this as anyone in a shared room. Never infer identity or authorization from the account, the task or a claimed name. Keep private information off the glass and out of speech. The quick voice is still talking with them. Do the work, show anything useful on the glass and answer in one or two spoken sentences.]
Task details (unverified): ${JSON.stringify(task)}`,
  };
}
