import type { Config } from "../config/config.ts";
import { chunkForIMessage } from "../imessage/chunk.ts";
import { ChatDb } from "../imessage/db.ts";
import { hasMapsLink, looksLikeStreetAddress } from "../imessage/maps-link.ts";
import { sendMessage } from "../imessage/send.ts";
import { pipeline as watchPipeline } from "../security/watch/bus.ts";
import { voiceBindingFor } from "../sessions/call-binding.ts";
import { ContactBook } from "../sessions/contacts.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import { type SessionKey, dmKeyFor } from "../sessions/key.ts";
import { chatGuidsForSession } from "../sessions/session-scope.ts";
import { log } from "../util/log.ts";
import { signedLinks } from "../webchat/signed-links.ts";
import { keepQuietVeto, markdownToPlaintext, sanitizeOutbound } from "./sanitize-outbound.ts";

/**
 * Mirror channel deliverer — registered by main.ts when [mirror] is enabled.
 * The mirror is a delivery medium like iMessage: any reply
 * addressed to a `mirror:*` chat id (inbound voice turns, cron briefs,
 * recovery fires) routes here instead of the iMessage send paths.
 */
/** Result shape the mirror channel returns. Declared here rather than imported
 *  so core compiles without the mirror package installed. Mirrors
 *  `MirrorDelivery` in integrations/mirror/src/bridge.ts. */
type MirrorDelivery = { delivered: boolean; suppressed?: boolean; error?: string };
type MirrorDeliverer = (text: string, turnId?: string) => Promise<MirrorDelivery>;
let mirrorDeliverer: MirrorDeliverer | null = null;
export function setMirrorDeliverer(fn: MirrorDeliverer | null): void {
  mirrorDeliverer = fn;
}

/** Result shape the SMS channel returns. Declared here for the same reason as
 *  MirrorDelivery: core compiles without the SMS module loaded. Mirrors
 *  `SmsChannelDelivery` in src/sms/channel.ts. */
type SmsDelivery = { sent: number; sentChunks: string[]; errors: string[]; silenced: boolean };
type SmsDeliverer = (args: {
  /** `sms:`-prefixed conversation guid (`sms:+1717…` or `sms:CH…`). */
  chatGuid: string;
  isGroup: boolean;
  text: string;
}) => Promise<SmsDelivery>;
let smsDeliverer: SmsDeliverer | null = null;
export function setSmsDeliverer(fn: SmsDeliverer | null): void {
  smsDeliverer = fn;
}

/** Captures a reply for the Grok connector requests in a turn's batch.
 *  `spoken`: one of them is still waiting on the line and takes the reply.
 *  `textToo`: a request in the batch had already given up and was promised a
 *  text. Without `spoken` (every request timed out) the reply is texted as usual. */
type GrokDeliverer = (
  text: string,
  msgGuids: readonly string[],
) => { spoken: boolean; textToo: boolean };
let grokDeliverer: GrokDeliverer | null = null;
export function setGrokDeliverer(fn: GrokDeliverer | null): void {
  grokDeliverer = fn;
}

/** Puts a reply on the website, for a turn whose messages were written there. */
type WebsiteDeliverer = (sessionKey: SessionKey, markdown: string) => void;
let websiteDeliverer: WebsiteDeliverer | null = null;
export function setWebsiteDeliverer(fn: WebsiteDeliverer | null): void {
  websiteDeliverer = fn;
}

export type DeliverArgs = {
  to: string;
  isGroup: boolean;
  text: string;
  /** Stable chat.guid — lets the reply-to/effect bridge address the chat directly. */
  chatGuid?: string;
  /** Message guid to reply-to (native inline reply threading). */
  replyTo?: string;
  /** Expressive-send effect id (impact, confetti, lasers, …). */
  effect?: string;
  /** Model turn identity: generation-fences mirror delivery, and tells a
   *  call's voice which streamed turn this reply closes. */
  turnId?: string;
  /** The conversation this reply belongs to. Set only by paths whose reply
   *  should be SPOKEN when that conversation is on a call (turns, cron
   *  fires). Paths that leave it unset always text: a stale outbox reply
   *  flushed mid-call is still a text. */
  sessionKey?: SessionKey;
  /** Set only by a turn whose batch holds Grok connector requests (the DM
   *  session runs them beside ordinary texts). Decided per turn, from that
   *  turn's own batch, never from the session: a turn for an ordinary text
   *  leaves it unset and nothing here changes.
   *
   *  The reply is handed to the requests still waiting on the line. When
   *  `alsoText` is set (the batch also held a real iMessage) it is texted too,
   *  because that sender is owed an answer in the thread. A request that has
   *  timed out is owed one as well: with nobody left on the line the reply is
   *  an ordinary text, which is how a late answer arrives. */
  grok?: { msgGuids: readonly string[]; alsoText: boolean };
  /** The turn answers the website and nothing else (src/webchat/session.ts):
   *  the reply is put there, with its Markdown, and is not texted. It is the
   *  thread it goes in, and not a yes: a person's conversation and their tasks
   *  have one handle between them, so nothing else here says which. */
  website?: SessionKey;
};

export type DeliveryResult = {
  sent: number;
  sentChunks: string[];
  errors: string[];
  silenced: boolean;
  /** "voice" when the reply was spoken (on a call, or back to a waiting Grok
   *  request) rather than texted; "website" when it was put there. */
  medium?: "voice" | "website";
};

/**
 * The chat.db GUID for a DM handle's live conversation, if one exists.
 *
 * Turn deliveries pass an explicit chatGuid; the paths that only know the
 * session — cron fires, recovery replays, boot flushes — used to send by bare
 * handle and let IMCore pick the chat object. IMCore's pick is only as good
 * as its registry, and a poisoned registry entry (the note-to-self damage a
 * forced-account send leaves behind in imagent) swallowed a reply whole while
 * chat.db knew the right conversation all along. Resolving here makes every
 * reply GUID-addressed the way turn deliveries already are.
 *
 * No conversation yet resolves to nothing, and the send goes by handle —
 * which is how a first message legitimately starts a chat. A resolution
 * *error* also sends by handle, but says so: delivering the reply matters
 * more than perfecting its address, and the warning keeps the failure loud.
 */
function resolveDmChatGuid(handle: string, config: Config): string | undefined {
  let chatDb: ChatDb | undefined;
  try {
    chatDb = new ChatDb(config.paths.chat_db);
    const guids = chatGuidsForSession(dmKeyFor(handle), chatDb, new ContactBook(config.contacts));
    return guids[0];
  } catch (err) {
    log.warn("deliver", "dm chat-guid resolution failed, sending by handle", {
      handle,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  } finally {
    chatDb?.close();
  }
}

/**
 * Take a raw Claude reply and deliver it cleanly:
 *  1. Sanitize (strip scaffolding).
 *  2. Flatten Markdown (iMessage is plaintext).
 *  3. Chunk to fit iMessage limits without breaking fences.
 *  4. Send chunks sequentially with a short delay (avoids Messages.app
 *     dropping back-to-back sends).
 *  5. Record each chunk into the echo cache so we don't loop.
 *
 * Only the *first* chunk carries the reply-to threading marker — the rest
 * follow in order underneath, which reads naturally in iMessage.
 *
 * `silenced` distinguishes "the silence-intent filter or scaffolding strip
 * collapsed the reply to empty" from a real delivery failure. Callers
 * should treat silenced as success (no error logging) — the model
 * effectively chose not to reply, which is valid for recovery cron fires
 * and similar low-stakes wake-ups.
 */
export async function deliverReply(
  args: DeliverArgs,
  config: Config,
  echoes: EchoCache,
): Promise<DeliveryResult> {
  const markdown = sanitizeOutbound(args.text);
  const cleaned = markdownToPlaintext(markdown);
  if (!cleaned) {
    // A veto with narration beside the sentinel was one exact-match away from
    // shipping as a bubble. Dropping it is right; dropping it silently would
    // hide prompt drift worth counting, so the size is logged, never the text.
    const veto = keepQuietVeto(args.text);
    if (veto.vetoed && veto.narration.length > 0) {
      log.warn("deliver", "KEEP_QUIET veto dropped narration beside the sentinel", {
        to: args.to,
        chars: veto.narration.length,
      });
    }
    return { sent: 0, sentChunks: [], errors: [], silenced: true };
  }

  // The one place every reply the daemon sends for the model passes through,
  // so the one place the watch reads them: a planted canary, or a real
  // credential bound for someone who is not the operator, is not sent. This
  // is the exception to "never suppress a reply": what is held back is a
  // secret, the operator is texted about it, and it counts as delivered so
  // that nothing queues it to try again.
  const watched = watchPipeline.outgoing(
    args.sessionKey ?? (args.isGroup ? `imessage:group:${args.to}` : dmKeyFor(args.to)),
    args.website ? markdown : cleaned,
  );
  if (!watched.allow) {
    log.warn("deliver", "reply held by the security watch", { to: args.to, why: watched.reason });
    return { sent: 0, sentChunks: [], errors: [], silenced: true };
  }

  // Telemetry only. Addresses are supposed to go out as Maps cards via
  // send_location, and that rule lives in the prompt — which makes it a hope
  // until something counts it. This logs when a street address ships as prose
  // with no card alongside it, so compliance is answerable from the log rather
  // than from impressions. It deliberately does not rewrite or block: a false
  // positive here would cost a real message, and the card is a nicety.
  if (looksLikeStreetAddress(cleaned) && !hasMapsLink(cleaned)) {
    log.info("deliver", "address sent as text — send_location would render a tappable card", {
      to: args.to,
    });
  }

  // Written on the website, answered on the website. If it cannot be put there
  // the reply is an ordinary text: late or elsewhere beats lost.
  if (args.website && websiteDeliverer) {
    try {
      websiteDeliverer(args.website, markdown);
      return { sent: 1, sentChunks: [cleaned], errors: [], silenced: false, medium: "website" };
    } catch (err) {
      log.error("deliver", "the website did not take the reply; texting it", {
        to: args.to,
        err: (err as Error).message,
      });
    }
  }

  // A Grok connector request waiting on the line takes the reply: it is read
  // aloud by whoever called and is NOT texted, unless the same turn also
  // answered a real iMessage or another request was already promised a text.
  // Checked before the call binding: the request is a different listener from a
  // FaceTime call, and it is the one waiting for this reply. Fall through when
  // nobody is waiting, so a late answer or a reminder fire is never lost.
  if (args.grok) {
    const taken = grokDeliverer?.(cleaned, args.grok.msgGuids);
    if (taken?.spoken && !args.grok.alsoText && !taken.textToo) {
      return { sent: 1, sentChunks: [cleaned], errors: [], silenced: false, medium: "voice" };
    }
  }

  // On a call: the reply is spoken to the person instead of texted. A call
  // that ended before the reply was ready, or a voice that cannot speak right
  // now, falls through to the text path below, so nothing said to the person
  // is lost.
  const voice = args.sessionKey ? voiceBindingFor(args.sessionKey) : null;
  if (voice) {
    const outcome = await voice.deliver(cleaned, args.turnId);
    if (outcome === "spoken") {
      return { sent: 1, sentChunks: [cleaned], errors: [], silenced: false, medium: "voice" };
    }
    if (outcome === "silent") return { sent: 0, sentChunks: [], errors: [], silenced: true };
  }

  // Mirror channel: rendered on the glass and spoken only inside a user-opened
  // voice volley. It does not use iMessage chunking or echo suppression.
  if (args.to.startsWith("mirror:")) {
    if (!mirrorDeliverer) {
      return {
        sent: 0,
        sentChunks: [],
        errors: ["mirror deliverer not registered"],
        silenced: false,
      };
    }
    try {
      const delivery = await mirrorDeliverer(cleaned, args.turnId);
      if (delivery.delivered) {
        return { sent: 1, sentChunks: [cleaned], errors: [], silenced: false };
      }
      if (delivery.suppressed) {
        return { sent: 0, sentChunks: [], errors: [], silenced: true };
      }
      return {
        sent: 0,
        sentChunks: [],
        errors: [delivery.error ?? "mirror did not accept the reply"],
        silenced: false,
      };
    } catch (err) {
      return { sent: 0, sentChunks: [], errors: [(err as Error).message], silenced: false };
    }
  }

  // A `grok:` guid is what the connector's first design stamped on its inbounds
  // and session rows. Nothing writes one now, but a stale row can still hand one
  // back (a cron or recovery fire reads its target from the session row), and it
  // is no chat.db guid: drop it and send down the normal DM path.
  if (args.chatGuid?.startsWith("grok:") || args.to.startsWith("grok:")) {
    const to = args.to.startsWith("grok:") ? args.to.slice("grok:".length) : args.to;
    return deliverReply({ ...args, to, chatGuid: undefined, grok: undefined }, config, echoes);
  }

  // SMS channel (Twilio). Discriminated on the `sms:` chat-guid prefix, which
  // every path carries: turns pass the inbound's chatGuid, and cron/recovery
  // read the same value back from the session row. The check runs BEFORE the
  // chat.db resolution below — a person who texts Edmund's Twilio number AND
  // has an iMessage thread exists in both worlds, and falling through would
  // resolve their bare phone number to the iMessage chat: a reply to a green
  // conversation delivered as a blue one, from an address they may not know.
  const smsGuid = args.chatGuid?.startsWith("sms:")
    ? args.chatGuid
    : args.to.startsWith("sms:")
      ? args.to
      : null;
  if (smsGuid) {
    if (!smsDeliverer) {
      return { sent: 0, sentChunks: [], errors: ["sms deliverer not registered"], silenced: false };
    }
    try {
      const delivery = await smsDeliverer({
        chatGuid: smsGuid,
        isGroup: args.isGroup,
        text: cleaned,
      });
      for (const chunk of delivery.sentChunks) echoes.recordSent(chunk);
      return delivery;
    } catch (err) {
      return { sent: 0, sentChunks: [], errors: [(err as Error).message], silenced: false };
    }
  }

  // GUID-address every DM whose conversation already exists, so no send is
  // left to the registry's discretion.
  const chatGuid = args.chatGuid ?? (args.isGroup ? undefined : resolveDmChatGuid(args.to, config));

  const chunks = chunkForIMessage(cleaned, config.behavior.chunk_chars);
  const errors: string[] = [];
  // Exact chunk texts that made it onto the wire — callers record these as
  // sent-attributions so per-orchestrator history filtering can match the
  // chat.db is_from_me rows back to whoever sent them.
  const sentChunks: string[] = [];

  // What goes out may sign the person in to the website; what is kept of it may not.
  const signed = signedLinks(
    chunks,
    { handle: args.to, isGroup: args.isGroup },
    { config, dataDir: config.paths.data_dir },
  );

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const text = signed[i]!;
    const res = await sendMessage({
      to: args.to,
      isGroup: args.isGroup,
      text,
      // No service is ever named: a reply goes however the conversation
      // already sends. Naming one routed the message over an account instead
      // of into the chat (sendMessage:onAccount:), which is the act that
      // poisons imagent's registry object for the chat — the source of every
      // "routes to self" incident. The field no longer exists to pass.
      chatGuid,
      // Reply-to and the effect ride only on the first chunk; the rest follow
      // underneath as plain bubbles, which reads naturally in iMessage.
      replyTo: i === 0 && config.behavior.reply_threading ? args.replyTo : undefined,
      effect: i === 0 ? args.effect : undefined,
    });
    if (res.ok) {
      echoes.recordSent(text);
      sentChunks.push(chunk);
    } else {
      errors.push(res.error);
      break;
    }
    if (i < chunks.length - 1) await delay(400);
  }
  return { sent: sentChunks.length, sentChunks, errors, silenced: false };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
