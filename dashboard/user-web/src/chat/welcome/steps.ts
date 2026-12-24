/**
 * What someone is shown the first time. Each step points at something on the
 * page by its `data-tour` name; `else` is where to point when that is inside
 * the menu and the menu is not in view.
 */
export type Step = { at: string; else?: string; title: string; text: string };

const keys = !matchMedia("(pointer: coarse)").matches;

export const STEPS: Step[] = [
  {
    at: "now",
    else: "write",
    title: "What matters now",
    text: "What waits for you, what comes next, and what Edmund just made. Press any of them to open it.",
  },
  {
    at: "write",
    title: "Talk to him from here",
    text: "It works just like texting. Add photos or files with the plus. What you say here he also knows when you text him from your phone.",
  },
  {
    at: "conversation",
    else: "menu",
    title: "This is where you talk",
    text: "One conversation with Edmund, the same one you have in Messages. Everything you two have said is in it, and it never starts over.",
  },
  {
    at: "tasks",
    else: "menu",
    title: "Something on the side",
    text: "A task is a separate window for one thing, like a trip or a document. You can also watch his agents here: helpers he sends off when something takes a while.",
  },
  {
    at: "topics",
    else: "menu",
    title: "Kept for you",
    text: "What you have talked about, files, reminders, and what Edmund remembers. Open a topic to go on without explaining it again.",
  },
  {
    at: "hide",
    title: "Someone walking by?",
    text: keys
      ? "This turns the page into plain notes. Press Esc twice to do the same, and twice again to come back."
      : "This turns the page into plain notes. Press Back there to return.",
  },
];
