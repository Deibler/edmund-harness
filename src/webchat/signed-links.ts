import type { Config } from "../config/config.ts";
import { loadPortalSecret } from "../portal/token.ts";
import { dmKeyFor, groupKeyFor } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { codeLine } from "../util/sign-in-text.ts";
import { type AccessStore, accessFor } from "./access.ts";
import { mayShowGroup, mayUseWebsite, siteOrigin } from "./admission.ts";

/**
 * A link to the website that opens it.
 *
 * Edmund writes the address and nothing more. On its way out it is given what
 * opens it, for whoever the text goes to and not for whoever the turn is
 * about. He never has the secret, so he cannot quote it, keep it or send it to
 * anyone else.
 *
 *   to a person   what signs them in, once, and the same thing as a code for a
 *                 browser that is asked for one
 *   to a group    a key to look at what he is doing for the group, which
 *                 opens for everybody in it and signs nobody in
 *
 * One text has one secret, whatever number of links are in it: the first one
 * opened signs the browser in, and the others need nothing.
 */

/** Where the page of all a group's tasks is. */
export const GROUP_PATH = "/group";

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The addresses that can carry a secret. `#hidden` is how he reads an older one
 * back (util/sign-in-text.ts), and may copy it. What follows must not go on
 * with the address, or this is another one.
 */
const linksTo = (origin: string, paths: string) =>
  new RegExp(`${literal(origin)}${paths}(?:#hidden)?(?![\\w/#?&=%@-]|[.:]\\w)`, "g");

/** A kind of place a text can go to, and what a link in it is given there. */
type Reader = {
  sessionKey: string;
  may: (config: Config, sessionKey: string) => boolean;
  /** The site itself or a job for a person; the page of all jobs or one of them for a group. */
  paths: string;
  secret: (access: AccessStore, sessionKey: string) => { key: string; after: string };
  /** Where a path the link was written with leads. */
  leads: (path: string | undefined) => string;
};

const person = (handle: string): Reader => ({
  sessionKey: dmKeyFor(handle),
  may: mayUseWebsite,
  paths: "(/job/[a-z0-9]+|/open|/)?",
  secret: (access, sessionKey) => {
    const { ticket, code } = access.invite(sessionKey);
    return { key: ticket, after: codeLine(code) };
  },
  leads: (path) => (path?.startsWith("/job/") ? path : "/open"),
});

const group = (chatGuid: string): Reader => ({
  sessionKey: groupKeyFor(chatGuid),
  may: mayShowGroup,
  paths: `(/job/[a-z0-9]+|${GROUP_PATH})`,
  secret: (access, sessionKey) => ({ key: access.groupKey(sessionKey), after: "" }),
  leads: (path) => path!,
});

/** Texts on their way out, as they are to be sent. Those with no link of ours are left as they are. */
export function signedLinks(
  texts: readonly string[],
  /** `handle`: who it goes to, or the chat GUID of a group. */
  to: { handle: string; isGroup: boolean },
  { config, dataDir }: { config: Config; dataDir: string },
): string[] {
  const asWritten = [...texts];
  const origin = siteOrigin(config);
  if (!origin) return asWritten;
  const reader = to.isGroup ? group(to.handle) : person(to.handle);
  const { sessionKey } = reader;
  const link = linksTo(origin, reader.paths);
  const last = texts.map((text) => text.search(link) >= 0).lastIndexOf(true);
  if (last < 0 || !reader.may(config, sessionKey)) return asWritten;
  try {
    const access = accessFor(config.webchat, dataDir, loadPortalSecret(dataDir));
    try {
      const { key, after } = reader.secret(access, sessionKey);
      const signed = texts.map((text) =>
        text.replace(link, (_, path?: string) => `${origin}${reader.leads(path)}#${key}`),
      );
      signed[last] += after;
      log.info("webchat", "signed the links in a text", { session: sessionKey });
      return signed;
    } finally {
      access.close();
    }
  } catch (err) {
    // The page then asks a person for a code, and says to a group that it needs
    // its link: a text is never held up for this.
    log.warn("webchat", "a link went out unsigned", { err: String(err).slice(0, 200) });
    return asWritten;
  }
}
