import { dayOf } from "@/lib/time";
import type { Note } from "@api/chat/types";

const STATUS: Record<NonNullable<Note["status"]>, string> = {
  decided: "Decided",
  "ruled-out": "Ruled out",
  told: "He told you",
  done: "Done",
};

export const statusOf = (n: Note): string => (n.status ? STATUS[n.status] : "");

/** The day it was written, or nothing for what holds in general. */
export const writtenOn = (n: Note): string => (n.date ? dayOf(n.date) : "");
