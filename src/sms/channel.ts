import { join } from "node:path";
import type { SessionPipeline } from "../channels/pipeline.ts";
import type { Config } from "../config/config.ts";
import type { InboundMessage } from "../imessage/types.ts";
import { isBlocked } from "../sessions/blocked.ts";
import { normalizeHandle } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { admitSmsSender } from "./admission.ts";
import { type TwilioCreds, fetchConversationParticipants } from "./client.ts";
import { estimateInboundUsd } from "./costs.ts";
import {
  HELD_QUIET_MS,
  type HeldSender,
  dueHeldNotices,
  foldHeldIntoTranscript,
  heldNoticeText,
} from "./held.ts";
import { classifyKeyword, keywordReply } from "./inbound.ts";
import {
  type FetchMessageMedia,
  type SmsMedia,
  downloadMedia,
  mediaNoun,
  parseMessageMedia,
  pruneStagedMedia,
  sdkMessageMediaFetcher,
} from "./media.ts";
import { type SmsChannelDelivery, type SmsDeliverArgs, createSmsSender } from "./sender.ts";
import { smsChatGuidFor, smsGroupKeyFor, smsKeyFor } from "./session.ts";
import type { SmsStore } from "./store.ts";

/**
 * The SMS channel — everything between the Twilio wire and the harness's
 * existing turn machinery.
 *
 * The shape copies the mirror: inbound webhooks become synthetic
 * `InboundMessage`s enqueued on the shared pipeline, and outbound goes
 * through a deliverer registered with `setSmsDeliverer` so
 * `channels/deliver.ts` needs no import of anything Twilio.
 *
 * ## Routing truths this module encodes
 *
 *  - **All inbound arrives via Conversations webhooks** (autocreation on the
 *    messaging service), because classic Programmable Messaging cannot
 *    receive a group MMS at all. A DM is simply a two-party Conversation.
 *  - **Outbound DMs use the Messages API** (status callbacks, no MAU cost);
 *    **outbound group replies POST into the Conversation**, which is the only
 *    way to address the room.
 *  - A Conversation is classified exactly once (participant fetch on first
 *    sight), then remembered. Sessions are keyed `sms:dm:<handle>` for DMs —
 *    person-keyed, so a deleted-and-recreated Conversation does not fork
 *    someone's history — and `sms:group:<CH sid>` for groups.
 */

export type SmsRuntime = {
  store: SmsStore;
  /** Registered with setSmsDeliverer. */
  deliverer: (args: SmsDeliverArgs) => Promise<SmsChannelDelivery>;
  /** Handle a validated onMessageAdded webhook. */
  onMessageAdded: (params: Record<string, string>) => Promise<void>;
  /** deps.sms providers for history + group roster. */
  depsProviders: {
    history: (conversationId: string, limit: number) => ReturnType<SmsStore["recentLines"]>;
    groupInfo: (
      conversationSid: string,
    ) => { friendlyName: string | null; participants: string[] } | null;
    /** How often a number writes on this line (announce/eligibility.ts). */
    engagement: {
      activeDays: (handle: string, sinceMs: number) => string[];
      firstSeenMs: (handle: string) => number | null;
    };
  };
  /**
   * Report held texts that are due, and arm the timer for the rest. Runs by
   * itself after a text is held and once after start; exposed so a test can
   * move the clock instead of waiting for it.
   */
  flushHeld: (now?: number) => void;
  /**
   * Stop looking for held texts, for good: no timer is left and the store is
   * not read again. The store is closed by whoever opened the channel.
   */
  stop: () => void;
};

export function createSmsChannel(opts: {
  config: Config;
  creds: TwilioCreds;
  pipeline: SessionPipeline;
  dataDir: string;
  /** Our own sending number, E.164. Used to recognize our echoes and to
   *  author group replies. */
  ownNumber: string;
  /** Does the operator know this number? (ContactBook + AddressBook.) The
   *  admission gate when [sms].allowlist is empty and unknown senders are
   *  not explicitly allowed. */
  isKnownSender?: (handle: string) => boolean;
  /** A name for a number, from the operator's books or learned in
   *  conversation. For the report of a held text; opens nothing. */
  describeSender?: (handle: string) => string | null;
  /**
   * Wake the operator's own conversation with this system event. Called
   * when a text from a number that is not admitted has been held. Absent
   * (no operator configured) the same words go to the log as a warning.
   */
  notifyOperator?: (text: string) => void;
  /** The operator's time zone, for the times in that report. */
  timeZone?: string;
  statusCallbackUrl?: string;
  /** The REST lookup of a message's attached media. Defaults to the Twilio
   *  SDK; tests pass the record they want Twilio to return. */
  fetchMessageMedia?: FetchMessageMedia;
}): SmsRuntime {
  const { config, creds, pipeline } = opts;
  // One sender, two processes: the daemon registers `deliver` as the
  // channel deliverer, and the MCP server builds its own from the same
  // factory. See src/sms/sender.ts.
  const { store, deliver: deliverer } = createSmsSender({
    config,
    creds,
    ownNumber: opts.ownNumber,
    statusCallbackUrl: opts.statusCallbackUrl,
    dataDir: opts.dataDir,
  });
  const own = normalizeHandle(opts.ownNumber);
  const sms = config.sms;
  const fetchMessageMedia = opts.fetchMessageMedia ?? sdkMessageMediaFetcher(creds);
  const mediaDir = join(opts.dataDir, "sms-media");
  let syntheticSeq = 0;

  const inboundFor = (params: {
    conversationId: string;
    isGroup: boolean;
    fromHandle: string;
    text: string;
    messageSid: string;
    attachments: string[];
    /** The transcript row's own stamp, so history can bound itself at this
     *  message exactly (see buildHistoryBundle's SMS branch). */
    atMs: number;
  }): InboundMessage => {
    const now = params.atMs;
    return {
      rowId: now * 1_000 + (syntheticSeq++ % 1_000),
      msgGuid: `sms-${params.messageSid}`,
      chatIdentifier: params.conversationId,
      chatGuid: smsChatGuidFor(params.conversationId),
      isGroup: params.isGroup,
      fromHandle: params.fromHandle,
      fromMe: false,
      text: params.text,
      timestampMs: now,
      attachments: params.attachments,
      attachmentTranscripts: {},
      service: "SMS",
      replyToGuid: null,
    };
  };

  // ── held texts ─────────────────────────────────────────────────────────
  // One timer, armed for the next moment a report could be due. What is due
  // is read from the store each time, so a restart loses nothing: the first
  // look after start reports whatever the last process had not.
  let heldTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const armHeld = (atMs: number | null): void => {
    if (heldTimer) clearTimeout(heldTimer);
    heldTimer = null;
    if (atMs === null) return;
    // Never tighter than a second: a wrong clock must not make this spin.
    const delay = Math.max(1_000, atMs - Date.now());
    heldTimer = setTimeout(() => flushHeld(), delay);
    heldTimer.unref?.();
  };
  // Nothing in here may throw. The timer that calls it has no caller to
  // catch anything, and an uncaught exception ends the daemon: a store that
  // could not be read would end it again five seconds into every start.
  const flushHeld = (now = Date.now()): void => {
    if (stopped) return;
    let nextCheckMs: number | null;
    try {
      // A blocked stranger's texts are kept, and the operator is not told of them.
      const held = store.held().filter((t) => !isBlocked(t.handle));
      const look = dueHeldNotices(held, now, store.lastHeldNoticeMs());
      nextCheckMs = look.nextCheckMs;
      if (look.due.length > 0) reportHeld(look.due, now);
    } catch (err) {
      // What is held is still in the store, so a later look finds it.
      log.warn("sms", "could not look for held texts", { err: String(err) });
      nextCheckMs = Date.now() + HELD_QUIET_MS;
    }
    armHeld(nextCheckMs);
  };
  const reportHeld = (due: HeldSender["texts"][], now: number): void => {
    const senders: HeldSender[] = due.map((texts) => ({
      handle: texts[0]!.handle,
      label: opts.describeSender?.(texts[0]!.handle) ?? null,
      texts,
    }));
    const text = heldNoticeText(senders, { timeZone: opts.timeZone });
    try {
      if (opts.notifyOperator) opts.notifyOperator(text);
      else log.warn("sms", "held texts, and no operator conversation to tell", { text });
      store.markHeldNotified(
        due.flat().map((t) => t.messageSid),
        now,
      );
      log.info("sms", "operator told of held texts", {
        senders: senders.map((s) => s.handle).join(","),
        texts: due.flat().length,
      });
    } catch (err) {
      // Not marked, so the next look tries again.
      log.warn("sms", "could not report held texts", { err: String(err) });
    }
  };
  // After start, not during it: whoever is told may not be wired yet.
  armHeld(Date.now() + 5_000);

  /**
   * Classify a Conversation on first sight: fetch participants once, count
   * the human addresses (anything that is not our own number), remember the
   * verdict. Failure to classify drops the message with a loud log rather
   * than guessing — a group turn misfiled as a DM would reply to one person
   * with words meant for the room.
   */
  const classify = async (
    conversationSid: string,
  ): Promise<{ kind: "dm" | "group"; peerHandle: string | null } | null> => {
    const known = store.conversationKind(conversationSid);
    if (known) return known;
    const participants = await fetchConversationParticipants(creds, conversationSid);
    if (!participants) return null;
    const humans = [
      ...new Set(
        participants
          .map((p) => (p.address ? normalizeHandle(p.address) : null))
          .filter((a): a is string => a !== null && a !== own),
      ),
    ];
    if (humans.length === 0) return null;
    if (humans.length === 1) {
      store.registerConversation(conversationSid, "dm", humans[0]);
      return { kind: "dm", peerHandle: humans[0]! };
    }
    store.registerConversation(conversationSid, "group");
    store.upsertGroup({ conversationSid, friendlyName: null, participants: humans });
    return { kind: "group", peerHandle: null };
  };

  const onMessageAdded = async (params: Record<string, string>): Promise<void> => {
    const conversationSid = params.ConversationSid ?? "";
    const messageSid = params.MessageSid ?? "";
    const author = normalizeHandle(params.Author ?? "");
    const body = (params.Body ?? "").trim();
    if (!conversationSid || !messageSid) return;

    // Our own REST-posted group replies come back through this webhook too.
    // Author is the reliable discriminator — dropping by body hash would also
    // swallow a person genuinely typing the same words.
    if (author === own) return;

    // Claim before any work: Twilio retries webhooks that did not 2xx fast,
    // and the claim must happen exactly once even under concurrent retries.
    // (The window between claim and enqueue is in-memory work; a crash there
    // loses one message rather than double-replying, which is the right side
    // of the trade for a channel where a duplicate reply reads as a glitch.)
    if (!store.claimInbound(messageSid)) return;

    const cls = await classify(conversationSid);
    if (!cls) {
      log.warn("sms", "unclassifiable conversation — message dropped", {
        conversationSid,
        messageSid,
      });
      return;
    }
    const isGroup = cls.kind === "group";
    const conversationId = isGroup ? conversationSid : (cls.peerHandle ?? author);

    // Carrier keywords are DM-only by design. In a group, a lone "Stop" is
    // far more often aimed at the conversation than at the carrier — a hard
    // opt-out recorded from group banter would silently kill DMs to that
    // person. Twilio's per-number-pair opt-out still applies underneath.
    if (!isGroup) {
      const kw = classifyKeyword(body);
      if (kw === "stop") {
        store.setOptedOut(author, body.toUpperCase());
        store.record({
          conversation: conversationId,
          direction: "in",
          fromHandle: author,
          body,
          messageSid,
        });
        log.info("sms", "opt-out recorded", { handle: author });
        const reply = keywordReply("stop", {
          carrierHandlesKeywords: sms.carrier_handles_keywords,
          helpText: sms.help_text,
        });
        if (reply)
          await deliverer({
            chatGuid: smsChatGuidFor(author),
            isGroup: false,
            text: reply,
            system: true,
          });
        return; // never a model turn
      }
      if (kw === "start") {
        store.setOptedIn(author, body.toUpperCase());
        store.record({
          conversation: conversationId,
          direction: "in",
          fromHandle: author,
          body,
          messageSid,
        });
        log.info("sms", "opt-in recorded", { handle: author });
        const reply = keywordReply("start", {
          carrierHandlesKeywords: sms.carrier_handles_keywords,
          helpText: sms.help_text,
        });
        if (reply)
          await deliverer({
            chatGuid: smsChatGuidFor(author),
            isGroup: false,
            text: reply,
            system: true,
          });
        return;
      }
      if (kw === "help") {
        store.record({
          conversation: conversationId,
          direction: "in",
          fromHandle: author,
          body,
          messageSid,
        });
        const reply = keywordReply("help", {
          carrierHandlesKeywords: sms.carrier_handles_keywords,
          helpText: sms.help_text,
        });
        if (reply)
          await deliverer({
            chatGuid: smsChatGuidFor(author),
            isGroup: false,
            text: reply,
            system: true,
          });
        return;
      }
    }

    // Admission. SMS sessions do not pass through the iMessage gate
    // (shouldAccept) or the guest-tier machinery — this enqueue IS the door,
    // so the check lives here, on the only path in. The rule is in
    // admission.ts.
    const admitted = (handle: string): boolean =>
      admitSmsSender(handle, { sms, store, isKnownSender: opts.isKnownSender }).admitted;
    if (!isGroup && !admitted(author)) {
      // Kept, and the operator told: a text that is dropped here is one
      // nobody ever learns was sent.
      const fresh = store.hold({ messageSid, conversationSid, handle: author, body });
      log.info("sms", "sender not admitted — text held", { handle: author, messageSid });
      if (fresh) flushHeld();
      return;
    }
    // Admitted now, and held before (they were let in by a send or a group
    // since): what they said then belongs in the history this turn reads.
    if (!isGroup) foldHeldIntoTranscript(store, author);
    // A group is admitted through its people: anyone can add a number to a
    // group MMS, so membership alone proves nothing. At least one participant
    // (or the author) must themselves be admitted or the room is ignored.
    if (isGroup) {
      const roster = store.groupInfo(conversationSid)?.participants ?? [];
      if (![author, ...roster].some(admitted)) {
        log.info("sms", "group with no admitted participant — ignored", { conversationSid });
        return;
      }
    }

    // Media. Twilio sends each photo as its own message with an empty body,
    // so an empty body is the signal to ask the REST record what came with
    // it (see src/sms/media.ts). `NumMedia`, which this used to read, is a
    // Programmable Messaging parameter the Conversations webhook never
    // sends: every photo was dropped, 9 of 9 from September to November.
    const got: SmsMedia[] = [];
    const attachments: string[] = [];
    let missed: string[] = [];
    // The webhook's `Media` field is undocumented in shape, so it is only a
    // hint to look; "[]" or "null" is no hint at all and must not cost a
    // REST round trip on every plain text.
    const webhookHintsMedia = /[^\s[\]]/.test((params.Media ?? "").replace(/^\s*null\s*$/, ""));
    if (!body || webhookHintsMedia) {
      try {
        const media = parseMessageMedia(await fetchMessageMedia(conversationSid, messageSid));
        const chatServiceSid = params.ChatServiceSid ?? "";
        for (const m of media) {
          const path = chatServiceSid
            ? await downloadMedia({ creds, chatServiceSid, media: m, destDir: mediaDir })
            : null;
          if (path) {
            got.push(m);
            attachments.push(path);
          } else {
            missed.push(mediaNoun(m));
          }
        }
        if (media.length > 0) pruneStagedMedia(mediaDir);
      } catch (err) {
        log.warn("sms", "message media lookup failed", {
          conversationSid,
          messageSid,
          err: String(err),
        });
        // An empty message is, in practice, always media. Saying something
        // didn't come through beats pretending nothing was sent.
        missed = ["attachment"];
      }
    }
    if (!body && attachments.length === 0 && missed.length === 0) return;

    const missedNote =
      missed.length > 0
        ? `[${missed.length === 1 ? withArticle(missed[0]!) : `${missed.length} attachments`} they sent didn't come through on your end; if it matters, ask them to send it again]`
        : "";
    const text = [body, missedNote].filter(Boolean).join("\n");
    // The transcript holds text only, so it records that media arrived: the
    // next turn's history then shows "[photo]" where a photo was, instead of
    // a gap.
    const marks = [
      ...got.map((m) => `[${mediaNoun(m)}]`),
      ...missed.map((noun) => `[${noun} that didn't come through]`),
    ];
    const recorded = [body, ...marks].filter(Boolean).join(" ");
    const atMs = Date.now();

    store.record({
      conversation: conversationId,
      direction: "in",
      fromHandle: author,
      body: recorded,
      messageSid,
      atMs,
    });

    log.info("sms", "inbound", {
      from: author,
      group: isGroup,
      ...(got.length + missed.length > 0 ? { media: got.length, mediaMissed: missed.length } : {}),
      est: `$${estimateInboundUsd(isGroup ? "mms" : "sms").toFixed(4)}`,
    });

    const key = isGroup ? smsGroupKeyFor(conversationSid) : smsKeyFor(cls.peerHandle ?? author);
    pipeline.enqueue(
      key,
      inboundFor({
        conversationId,
        isGroup,
        fromHandle: author,
        text,
        messageSid,
        attachments,
        atMs,
      }),
    );
  };

  return {
    store,
    deliverer,
    onMessageAdded,
    flushHeld,
    stop: () => {
      stopped = true;
      armHeld(null);
    },
    depsProviders: {
      history: (conversationId, limit) => store.recentLines(conversationId, limit),
      groupInfo: (conversationSid) => {
        const g = store.groupInfo(conversationSid);
        return g ? { friendlyName: g.friendlyName, participants: g.participants } : null;
      },
      engagement: {
        activeDays: (handle, sinceMs) => store.inboundDays(handle, sinceMs),
        firstSeenMs: (handle) => store.firstInboundMs(handle),
      },
    },
  };
}

function withArticle(noun: string): string {
  return /^[aeiou]/i.test(noun) ? `an ${noun}` : `a ${noun}`;
}
