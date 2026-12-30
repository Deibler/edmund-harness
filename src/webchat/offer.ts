import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import { loadPortalSecret } from "../portal/token.ts";
import { log } from "../util/log.ts";
import { accessFor, invitationLasts } from "./access.ts";
import { mayUseWebsite, siteOrigin } from "./admission.ts";
import { isWebInbound } from "./session.ts";

/**
 * Telling somebody about the website while they are at work, where it helps.
 *
 * Read from four months of texts (2026-12-23): 101 photos of a computer
 * screen on 54 occasions from 11 people, 39 of them in working hours, and one
 * person asking again and again for a link to be sent to their work email.
 * The general announcements (src/announce/) offer on a timer: of 44 offers on
 * record 2 were ever mentioned. So this one names the moment, and asks for it
 * to be used.
 *
 * What the code knows is that a picture came, a computer was named, or it is
 * a working day. Whether they are at a computer is the model's to see: of 223
 * photos an on-device classifier took for a screen, about half were car
 * scanners, card machines and tablets.
 *
 * What he has offered is read from what he sent (`SAID`), and that they use
 * it from their sign-ins, so neither can be remembered wrong.
 */
export type OfferTurn = {
  messages: readonly { text: string | null; service: string }[];
  hasPicture: boolean;
  /** The chat.db rows that are this conversation. */
  chatGuids: readonly string[];
};

type OfferDeps = { config: Config; dataDir: string; chatDb: ChatDb; now?: () => number };

const DAY = 86_400_000;
/** Once he has offered, not again for this long, and on only so many days. */
const QUIET_DAYS = 7;
const MAX_OFFERS = 3;
const LOOK_BACK_DAYS = 365;
/** How long after an offer they may be answering it. */
const ANSWER_DAYS = 2;

/** What the note asks him to call it. In 20,169 earlier texts he never said it. */
const SAID = "my website";

/** At a computer, or moving something onto one, in the words people used. */
const AT_A_COMPUTER =
  /\b(?:my|our|the|a|this|work|home) (?:work |home )?(?:computer|laptop|desktop|pc|mac ?book|mac)\b|\bone ?drive\b|\bwork e-?mail\b|\be-?mail (?:it|them|this|that|those|both|me)\b|\b(?:to|from) my e-?mail\b|\bcopy(?:ing)? (?:and|&|n) past(?:e|ing)\b|\bat work\b/i;
const ASKS_ABOUT_IT = /\b(?:your|edmund'?s) (?:web ?)?site\b/i;

const OFFER = [
  "Your website: this same conversation, open in a browser on a computer. They have never used it, and people at work are who it is for. Go by what they sent, the time, and what you know of their job. If they are at work, or at any computer, tell them about it in this reply instead of saving it for later.",
  `Answer what they asked first, in full. Then explain it in a short paragraph of its own, two or three plain sentences for someone who has never heard of it: it is this same chat with you on their computer, with everything the two of you have said already there, and nothing to install and no password. Name the one thing it would do for them with what they just sent: paste a screenshot instead of photographing the screen, drop a file in, copy what you wrote straight into their email, or save your file right where they need it. Call it "${SAID}", and end by asking if they want you to text them the link. send_chat_link sends it once they say yes.`,
  "Leave it for another time only when they are plainly not at a computer a browser runs on (driving, travelling, on a shop floor or in a garage, with just a phone, a scanner or a machine's own screen in front of them), when somebody is ill, hurt or upset or the matter is urgent (then not a word about it), or when they have said no to it.",
].join("\n");

const again = (atMs: number) =>
  `You told them about it on ${new Date(atMs).toLocaleDateString("en-US", { month: "long", day: "numeric" })} and they have not opened it. This time one sentence is enough, put a different way, around what they are doing now.`;

const facts = (config: Config, host: string) =>
  [
    `Your website, if they ask about it or take you up on it: this same conversation, open in a browser. Nothing to install, no account, no password. send_chat_link texts them a link and a short code; the code is for a computer without Messages, typed in at ${host}. Either works once, within ${invitationLasts(config.webchat.link_minutes)}, and you can always send another.`,
    `It opens their conversation with you and nobody else's; group chats are not there. A browser stays signed in until it goes ${config.webchat.idle_days} days unused${config.webchat.announce_sign_in ? ", they get a text at every sign-in" : ""}, and you can sign it out for them. There they can paste or drop in pictures and files, copy a draft or a table with one press, download what you made, and see what you are working on. Hide swaps the page for plain notes at once.`,
    "On a computer their employer runs, the employer may block the site or be able to see what is on it. Say so if they ask whether it is private there.",
  ].join("\n");

/** Makes the function a turn asks for its note: null when there is nothing to say. */
export function makeWebsiteOffer(deps: OfferDeps) {
  const { config } = deps;
  const clock = deps.now ?? Date.now;
  /** The day each conversation was last shown it only because of the hour. */
  const shownForTheHour = new Map<string, string>();

  return (sessionKey: string, turn: OfferTurn): string | null => {
    const origin = siteOrigin(config);
    if (!origin || !mayUseWebsite(config, sessionKey)) return null;
    if (turn.messages.some(isWebInbound)) return null;
    const says = (words: RegExp) => turn.messages.some((m) => words.test(m.text ?? ""));
    const now = clock();
    const today = new Date(now).toDateString();
    const why = turn.hasPicture
      ? "picture"
      : says(AT_A_COMPUTER)
        ? "words"
        : isWorkTime(now) && shownForTheHour.get(sessionKey) !== today
          ? "work hours"
          : null;
    const asks = says(ASKS_ABOUT_IT);
    if (!why && !asks) return null;

    const offered = daysOffered(deps.chatDb, turn.chatGuids, now - LOOK_BACK_DAYS * DAY);
    const last = offered.at(-1) ?? Number.NEGATIVE_INFINITY;
    const note = (kind: string, text: string) => {
      log.info("webchat", "website note shown to the turn", {
        session: sessionKey,
        kind,
        why: kind === "offer" ? why : undefined,
        offered_before: offered.length,
      });
      return text;
    };
    if (asks) return note("facts", facts(config, new URL(origin).host));
    if (hasBeenThere(deps, sessionKey)) return null;
    if (now - last < ANSWER_DAYS * DAY) return note("facts", facts(config, new URL(origin).host));
    if (offered.length >= MAX_OFFERS || now - last < QUIET_DAYS * DAY) return null;
    if (why === "work hours") shownForTheHour.set(sessionKey, today);
    return note("offer", offered.length > 0 ? `${OFFER}\n${again(last)}` : OFFER);
  };
}

function isWorkTime(atMs: number): boolean {
  const at = new Date(atMs);
  const weekday = at.getDay() >= 1 && at.getDay() <= 5;
  return weekday && at.getHours() >= 8 && at.getHours() < 17;
}

/** The last time on each day that he named the website to them, oldest first. */
function daysOffered(chatDb: ChatDb, chatGuids: readonly string[], sinceMs: number): number[] {
  if (chatGuids.length === 0) return [];
  // The body is an archive that holds the text as UTF-8, so its bytes can be
  // searched without unpacking it. "y website" also finds "My website".
  const words = SAID.slice(1);
  const times = chatDb
    .query<{ at: number }>(
      `SELECT m.date / 1000000 + 978307200000 AS at
         FROM chat c
         JOIN chat_message_join j ON j.chat_id = c.ROWID
         JOIN message m ON m.ROWID = j.message_id
        WHERE c.guid IN (${chatGuids.map(() => "?").join(",")})
          AND m.is_from_me = 1 AND m.date >= ?
          AND (instr(m.text, ?) > 0 OR instr(m.attributedBody, CAST(? AS BLOB)) > 0)
        ORDER BY m.date`,
    )
    .all(...chatGuids, (sinceMs - 978_307_200_000) * 1_000_000, words, words);
  // One explanation can be sent as several texts, so it is days that count.
  return [...new Map(times.map(({ at }) => [new Date(at).toDateString(), at])).values()];
}

function hasBeenThere({ config, dataDir }: OfferDeps, sessionKey: string): boolean {
  const access = accessFor(config.webchat, dataDir, loadPortalSecret(dataDir));
  try {
    return access.isWelcomed(sessionKey) || access.devices(sessionKey).length > 0;
  } finally {
    access.close();
  }
}
