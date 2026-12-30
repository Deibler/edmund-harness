import type { Config } from "../config/config.ts";
import { loadPortalSecret } from "../portal/token.ts";
import { dmKeyFor } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { codeLine } from "../util/sign-in-text.ts";
import { accessFor } from "./access.ts";
import { mayUseWebsite, siteOrigin } from "./admission.ts";

/**
 * A link to the website that opens it.
 *
 * Edmund writes the address and nothing more. On its way to a person's own
 * chat it is given what signs them in, and the same thing as a code for a
 * browser that is asked for one. He never has the secret, so he cannot quote
 * it, keep it or send it to anyone else, and it is made for whoever the text
 * goes to, not for whoever the turn is about.
 *
 * One text has one invitation, whatever number of links are in it: the first
 * one opened signs the browser in, and the others need nothing.
 */

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The addresses that can carry a key: the site itself, and a job. `#hidden` is
 * how he reads an older one back (util/sign-in-text.ts), and may copy it. What
 * follows must not go on with the address, or this is another one.
 */
const linksTo = (origin: string) =>
  new RegExp(
    `${literal(origin)}(/job/[a-z0-9]+|/open|/)?(?:#hidden)?(?![\\w/#?&=%@-]|[.:]\\w)`,
    "g",
  );

/** Texts on their way to one person, as they are to be sent. The others are left as they are. */
export function signedLinks(
  texts: readonly string[],
  to: { handle: string; isGroup: boolean },
  { config, dataDir }: { config: Config; dataDir: string },
): string[] {
  const asWritten = [...texts];
  const origin = siteOrigin(config);
  if (!origin || to.isGroup) return asWritten;
  const link = linksTo(origin);
  const last = texts.map((text) => text.search(link) >= 0).lastIndexOf(true);
  const sessionKey = dmKeyFor(to.handle);
  if (last < 0 || !mayUseWebsite(config, sessionKey)) return asWritten;
  try {
    const access = accessFor(config.webchat, dataDir, loadPortalSecret(dataDir));
    try {
      const { ticket, code } = access.invite(sessionKey);
      const signed = texts.map((text) =>
        text.replace(link, (_, path?: string) =>
          path?.startsWith("/job/") ? `${origin}${path}#${ticket}` : `${origin}/open#${ticket}`,
        ),
      );
      signed[last] += codeLine(code);
      log.info("webchat", "signed the links in a text", { session: sessionKey });
      return signed;
    } finally {
      access.close();
    }
  } catch (err) {
    // The page then asks for a code, as it does anyone: a text is never held up for this.
    log.warn("webchat", "a link went out unsigned", { err: String(err).slice(0, 200) });
    return asWritten;
  }
}
