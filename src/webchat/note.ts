import type { InboundMessage } from "../imessage/types.ts";
import { isWebInbound } from "./session.ts";
import { taskChannelNote } from "./task-notes.ts";

type Noted = Pick<InboundMessage, "service" | "about">;

/**
 * What a turn is told about the website, in the envelope of a turn that holds
 * a message written there.
 */
export function websiteNote(messages: readonly Noted[]): string | null {
  const channel = channelNote(messages);
  return channel && [channel, ...aboutNotes(messages)].join("\n");
}

/**
 * They wrote it from the page of an agent or a topic, so it can leave out
 * what it is about. Said to the model, or "is it done?" would be a guess.
 */
function aboutNotes(messages: readonly Noted[]): string[] {
  const all = new Map(
    messages.flatMap(({ about: a }) => (a && a.kind !== "task" ? [[a.id, a] as const] : [])),
  );
  return [...all.values()].map((a) =>
    a.kind === "agent" || a.kind === "job"
      ? `Written from the page of the ${a.kind === "job" ? "job" : "helper"} "${a.title}" (${a.id}) on the website, so it is about that unless it says otherwise.`
      : `Written from the page of an earlier topic of this conversation, "${a.title}", on the website: they are picking it up again. Search your messages with them for what is not in front of you.`,
  );
}

function channelNote(messages: readonly Noted[]): string | null {
  const web = messages.filter(isWebInbound).length;
  if (web === 0) return null;
  if (web < messages.length) {
    return (
      "Channel: some of these came as texts and some from your website, all from the same person in this same conversation. " +
      "Your reply goes out as a text, which the website shows too."
    );
  }
  const task = messages.find((m) => m.about?.kind === "task")?.about;
  return [
    task
      ? taskChannelNote(task.title)
      : "Channel: your website, where this same conversation is open on their computer or phone. Same thread, same you, only the medium differs: they see their texts and yours there as well.",
    "Your reply appears on the website and is not texted.",
    "Markdown is shown properly there (lists, tables, code blocks, links), so use it where it helps, and give a task that needs a fuller answer a fuller one. Ordinary talk stays as short as it is in a text.",
    'They are often there to get something done elsewhere, so hand it over ready to use. Words they will send or paste somewhere (an email, a message, a post) go in a fenced block marked ```email, starting with a "Subject:" line when it is one: it is shown as a draft with a Copy button, so keep your own remarks outside it. A table can be copied straight into a spreadsheet. When they want an Excel, Word or PDF file, make the real file and send it with send_attachment.',
    "send_message, send_attachment and send_location also go to the website during this turn.",
    'When they ask you to text them, or something should reach their phone, pass where: "messages" and it goes to Messages.',
    "There are no tapbacks or effects on the website: where you would have tapped one, reply KEEP_QUIET or say it in a word.",
  ].join(" ");
}

/** How a message shown to a turn already running is told apart from the turn's own medium. */
export function mediumWhileRunning(
  msg: { service: string },
  answeringOnWebsite: boolean,
): string | null {
  if (isWebInbound(msg)) {
    return answeringOnWebsite ? null : 'on the website: answer with where: "website"';
  }
  return answeringOnWebsite ? 'by text: answer with where: "messages"' : null;
}

/** What a person is texted when a browser signs in to their conversation, `agoMs` after it did. */
export function signInNotice(label: string, agoMs = 0): string {
  const minutes = Math.round(agoMs / 60_000);
  const ago = minutes < 90 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
  const did =
    minutes < 5
      ? `${label} just signed in to our chat on the website.`
      : `${label} signed in to our chat on the website about ${ago} ago.`;
  return `${did} If that wasn't you, tell me to sign it out.`;
}
