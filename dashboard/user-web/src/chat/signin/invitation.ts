/**
 * What the page says of the link it was opened with, and what its button does.
 *
 * Whose conversation it is comes first. A link can come from anyone, and what
 * is written next would go into their conversation, so until that is known
 * there is nothing to open.
 */
export function invitation(
  hint: string | null,
  unanswered: boolean,
  /** They came by a link to a job, and that is what opens. */
  toJob = false,
): { line: string; label: string; press: "open" | "ask" | null } {
  const label = toJob ? "See the work" : "Open my conversation";
  if (hint) {
    return { line: `Edmund's conversation with ${hint}, in this browser.`, label, press: "open" };
  }
  return unanswered
    ? { line: "This link could not be checked just now.", label: "Try again", press: "ask" }
    : { line: "Checking your link.", label, press: null };
}
