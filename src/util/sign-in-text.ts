/** A secret is 43 letters; one cut short still counts, and another site's `/open#prices` does not. */
const LINK = /(\/open)#[\w-]{20,}/g;
/** The same on a link to a job or to a group's page, which are links without it. After
 *  a group's key the page writes where in it somebody is, and they may paste that. */
const WORK_LINK = /(\/job\/[a-z0-9]+|\/group)#[\w-]{20,}(?:\/[\w%/-]*)?/g;
const CODE = "[2-9B-DF-HJ-NP-TV-Z]{3}(?:-[2-9B-DF-HJ-NP-TV-Z]{3}){2}";
const ANY_CODE = new RegExp(`\\b${CODE}\\b`, "g");
const SENT_CODE = new RegExp(`\\b(enter) ${CODE}\\b`, "g");

const IF_ASKED = "If it asks for a code:";
/** What is added under a link that signs somebody in (webchat/signed-links.ts). */
export const codeLine = (code: string): string => `\n\n${IF_ASKED} ${code}`;
const CODE_LINE = new RegExp(`\\s*${IF_ASKED} ${CODE}`, "g");

/**
 * A text without what would sign somebody in. The website's invitations are
 * texted into the conversation, and the conversation is read by more than the
 * person: a link in it is live for a day. What is left of an invitation still
 * says that it was one (`shownSignIn`). A link he wrote himself is left as he
 * wrote it, without what was added on its way out: he goes by his own texts,
 * and would write the line again by hand.
 *
 * In what the other person wrote (`ours` false) a code is hidden only in the
 * words it was sent in, which a reaction or a quote repeats: a number of their
 * own in the same shape is theirs to be remembered.
 */
export function withoutSignIn(text: string, ours = true): string {
  const unlinked = text.replace(LINK, "$1#hidden").replace(WORK_LINK, "$1").replace(CODE_LINE, "");
  return ours ? unlinked.replace(ANY_CODE, "(code)") : unlinked.replace(SENT_CODE, "$1 (code)");
}

/**
 * The same for the person's own eyes, on the website: the text that carried an
 * invitation is said to be one, in place of an address nobody can use again.
 */
export function shownSignIn(text: string): string {
  const hidden = withoutSignIn(text);
  // Alone, or quoted by a reaction.
  if (/^(?:\w+ [“"])?\S+\/open#hidden[”"]?$/.test(hidden.trim())) {
    return "A link to sign in to this website.";
  }
  return hidden.replace(/\/open#hidden\b/g, "/");
}
