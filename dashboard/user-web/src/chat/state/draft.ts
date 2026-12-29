import type { About, ChatFile } from "@api/chat/types";
import { send } from "./actions";
import { useTaskId } from "./in-task";
import { place } from "./place";
import { session } from "./session";
import { createStore, useStore } from "./store";
import { show } from "./ui";

/**
 * What is being written: one message for the conversation, wherever on the
 * site it is written, and one for each task. Its files are in draft-files.ts.
 */

export type DraftFile = {
  key: string;
  file: ChatFile;
  /** How much has gone up, from 0 to 1. */
  part: number;
  /** The server's id for it, once it has all arrived. */
  id: string | null;
  error: string | null;
  cancel: AbortController;
};

export type Draft = {
  text: string;
  files: DraftFile[];
  /** The topic or agent it goes on with. */
  about: About | null;
  notice: string | null;
  /** Counts the times something asked for the field to be written in. */
  asked: number;
};
const BLANK = { text: "", files: [], about: null, notice: null };
const NEW: Draft = { ...BLANK, asked: 0 };

/** The words outlast a reload of this tab, and nothing more. */
const KEPT = "writing";
const nameFor = (task: string | null) => (task === null ? KEPT : `${KEPT}/${task}`);

function restored(): Record<string, Draft> {
  try {
    const names = Object.keys(sessionStorage).filter((name) => name.startsWith(KEPT));
    return Object.fromEntries(
      names.map((name) => [name, { ...NEW, text: sessionStorage.getItem(name) ?? "" }]),
    );
  } catch {
    return {};
  }
}
function keep(name: string, text: string): void {
  try {
    if (text) sessionStorage.setItem(name, text);
    else sessionStorage.removeItem(name);
  } catch {
    // Private browsing: a reload loses it.
  }
}

/** Every draft there is, by the name it is kept under. */
const store = createStore<Record<string, Draft>>(restored());
export const draftFor = (task: string | null): Draft => store.get()[nameFor(task)] ?? NEW;

/** Of the message being written where this is shown. */
export function useDraft<P>(pick: (d: Draft) => P): P {
  const name = nameFor(useTaskId());
  return useStore(store, (all) => pick(all[name] ?? NEW));
}

export function change(task: string | null, to: (d: Draft) => Partial<Draft>): void {
  const now = draftFor(task);
  const next = { ...now, ...to(now) };
  store.set({ [nameFor(task)]: next });
  if (next.text !== now.text) keep(nameFor(task), next.text);
}

// Whoever signs in next does not find what the last person was writing.
session.subscribe(() => {
  if (session.get().phase !== "signed-out") return;
  const left = Object.entries(store.get()).filter(([, d]) => d.text || d.files.length > 0);
  if (left.length === 0) return;
  for (const [name] of left) keep(name, "");
  store.set(Object.fromEntries(left.map(([name, d]) => [name, { ...d, ...BLANK }])));
});

export function setText(task: string | null, text: string): void {
  const most = session.get().limits.messageChars;
  const long = most > 0 && text.length > most;
  change(task, () => ({
    text: long ? text.slice(0, most) : text,
    notice: long ? "That is as long as one message can be. Add the rest as a file." : null,
  }));
}
export const clearAbout = (task: string | null) => change(task, () => ({ about: null }));

/**
 * Begin a message, where there is a field to write it in: in the conversation,
 * or in the task it belongs to. What was already written stays.
 */
export function write({
  about,
  text,
  task = null,
}: { about?: About; text?: string; task?: string | null }): void {
  change(task, (d) => ({
    ...(about ? { about } : {}),
    text: d.text.trim() || !text ? d.text : text,
    asked: d.asked + 1,
  }));
  if (task) show("task", task);
  else if (place.get().page !== "home") show("conversation");
}

/** Something to say, and every file has arrived. */
export const isReady = (d: Draft): boolean =>
  (d.text.trim() !== "" || d.files.length > 0) && d.files.every((f) => f.id !== null);
export const isEmpty = (d: Draft): boolean => d.text.trim() === "" && d.files.length === 0;

/** False when there is nothing to send yet. */
export function sendDraft(task: string | null): boolean {
  const draft = draftFor(task);
  if (!isReady(draft)) return false;
  const files = draft.files.map((f) => ({ id: f.id as string, file: f.file }));
  send(task, { text: draft.text.trim(), files, about: draft.about });
  change(task, () => BLANK);
  return true;
}
