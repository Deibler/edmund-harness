import { type SecretScanner, keyShapesIn } from "../security/watch/secrets.ts";
import { withoutSignIn } from "../util/sign-in-text.ts";

/**
 * What of a conversation may go to the model that sorts it, which is not on
 * this machine. A topic is a matter, and no matter is lost with the code to a
 * door or the address that opens someone's own page.
 */

const LINK = /\bhttps?:\/\/[^\s<>"')\]]*[^\s<>"')\],.;:!?]/gi;
/** So long without a break, and with a digit in it, is made by a machine to be hard to guess. */
const isToken = (part: string): boolean => /[A-Za-z0-9]{16,}/.test(part) && /\d/.test(part);
const TUNNEL = /\.trycloudflare\.com$/i;

const SPEAKS_OF_A_CODE = /\b(?:codes?|passcode|pin|otp|one[- ]time|verification|2fa)\b/i;
const CODE =
  /\b(?:[A-Z]{1,3}-)?\d{3}[- ]?\d{3}\b|\b(?!\d{4}-\d\d\b)\d{4,8}\b|\b[0-9A-Z]{3}(?:-[0-9A-Z]{3}){2}\b/gi;
const PASSWORD = /\b(pass(?:word|code|phrase|wd)|pwd?)(\s*(?:is|=|:)\s*)\S+/gi;

/** Where a link leads, without what it hands over there. */
function bareLink(link: string): string {
  const [address = ""] = link.split(/[?#]/);
  const host = /^https?:\/\/([^/:]+)/i.exec(address)?.[1] ?? "";
  // The name of a tunnel is all that keeps it private.
  if (TUNNEL.test(host)) return "(link)";
  const parts = address.split("/");
  return parts.map((part, i) => (i > 2 && isToken(part) ? "(token)" : part)).join("/");
}

export function fitToSend(text: string): string {
  const bare = withoutSignIn(text).replace(LINK, bareLink).replace(PASSWORD, "$1$2(left out)");
  return SPEAKS_OF_A_CODE.test(bare) ? bare.replace(CODE, "(code)") : bare;
}

/** The same request without any line that has a key in it: one of this machine's, or one that looks like one. */
export const withoutKeys = (input: string, known: Pick<SecretScanner, "find">): string =>
  input
    .split("\n")
    .filter((line) => known.find(line).length === 0 && keyShapesIn(line).length === 0)
    .join("\n");
