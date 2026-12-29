/** A secret is 43 letters; one cut short still counts, and another site's `/open#prices` does not. */
const LINK = /(\/open)#[\w-]{20,}/g;
const CODE = "[2-9B-DF-HJ-NP-TV-Z]{3}(?:-[2-9B-DF-HJ-NP-TV-Z]{3}){2}";
const ANY_CODE = new RegExp(`\\b${CODE}\\b`, "g");
const SENT_CODE = new RegExp(`\\b(enter) ${CODE}\\b`, "g");

/**
 * A text without what would sign somebody in. The website's invitations are
 * texted into the conversation, and the conversation is read by more than the
 * person: a link in it is live for half an hour. What is left of a link still
 * says that it was one (`shownSignIn`).
 *
 * In what the other person wrote (`ours` false) a code is hidden only in the
 * words it was sent in, which a reaction or a quote repeats: a number of their
 * own in the same shape is theirs to be remembered.
 */
export function withoutSignIn(text: string, ours = true): string {
  const unlinked = text.replace(LINK, "$1#hidden");
  return ours ? unlinked.replace(ANY_CODE, "(code)") : unlinked.replace(SENT_CODE, "$1 (code)");
}

/**
 * The same for the person's own eyes, on the website: the text that carried an
 * invitation is said to be one, in place of an address nobody can use again.
 */
export function shownSignIn(text: string): string {
  const hidden = withoutSignIn(text);
  return /\/open#hidden\b/.test(hidden) ? "A link to sign in to this website." : hidden;
}
