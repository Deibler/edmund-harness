import { confirmDelivery } from "../../announce/offer.ts";
import { deliverySettles, settleBurst } from "../../cron/retry-marker.ts";
import { isPermanentSendError } from "../../imessage/send.ts";
import { TypingSession } from "../../imessage/typing.ts";
import { spokenSessionFor } from "../../sessions/call-binding.ts";
import { chatIdFromKey, conversationKey, isSmsSession, taskOf } from "../../sessions/key.ts";
import { log, shortSession } from "../../util/log.ts";
import { repliesOnWebsite } from "../../webchat/session.ts";
import { deliverReply } from "../deliver.ts";
import { peekPending } from "../session-queue.ts";
import type { TurnSend, openTurnSends } from "../turn-sends.ts";
import { needsWorkAck, workAck } from "../work-ack.ts";
import { scheduleLostReplyResend } from "./resend.ts";
import { type Turn, offerDeps } from "./state.ts";

/**
 * How a turn is heard: the typing bubble, the notes it sends on the way and
 * its reply. Everything a turn sends goes through here, in the order it was said.
 */
export function openDelivery(
  turn: Turn,
  modelTurn: {
    signal: AbortSignal;
    sends: ReturnType<typeof openTurnSends>;
    atEnd: (undo: () => void) => void;
  },
) {
  const { key, first, isGroup, deps, guest, mirrorTurn, callVoice, grokTurn, chippingIn } = turn;
  const { config, state, echoes } = deps;

  // Only a spoken request is read on the line, so only it hides the typing bubble:
  // a tell_edmund / report_to_edmund reply is a text, and the owner may watch for it.
  const grokOnly = grokTurn?.spoken === true && !grokTurn.alsoText;

  // Typing bubble lifecycle for this turn. Fires only when the model
  // actually starts producing events (via the runner's onTyping hook),
  // and explicitly stops just before each sendDeliver so the
  // bubble fades exactly when the real reply lands. Held for the
  // whole turn, so the same session is shared across coalesce
  // iterations — one bubble per turn, not per iteration.
  const typing =
    // SMS has no typing-indicator concept and the TypingSession target would
    // be a synthetic `sms:` guid the iMessage bridge cannot resolve.
    config.behavior.auto_typing &&
    !mirrorTurn &&
    !callVoice &&
    !isSmsSession(key) &&
    !grokOnly &&
    !chippingIn &&
    !repliesOnWebsite(turn.webTurn)
      ? new TypingSession({
          isGroup,
          // The GUID the message arrived on, for DMs as much as groups: a bare
          // handle leaves the pick to IMCore's registry, and a poisoned entry
          // points the bubble at the note-to-self thread instead of the person.
          target: first.chatGuid || chatIdFromKey(key),
        })
      : null;

  // Liveness: show the typing bubble when a turn runs `liveness_typing_seconds`
  // without any sign of life.
  //
  // Typing normally starts the moment the model emits a text block or does a
  // mid-turn send. A turn that only thinks and calls tools emits neither, so it
  // used to sit silent — and the harness filled that silence with a canned
  // "still on it" text, which read as filler in front of the real reply.
  // Turning the bubble on says the same thing the way a person does, and it
  // clears itself when the reply lands.
  //
  // Skipped for mirror (its glass shows lifecycle already) and catch-up turns
  // (nobody is waiting on those).
  let livenessTypingTimer: ReturnType<typeof setTimeout> | null = null;
  let livenessTypingArmedThisBatch = false;
  const cancelLivenessTyping = () => {
    if (livenessTypingTimer) clearTimeout(livenessTypingTimer);
    livenessTypingTimer = null;
  };
  const armLivenessTyping = () => {
    const seconds = config.behavior.liveness_typing_seconds;
    if (seconds <= 0 || mirrorTurn || callVoice || turn.catchUp || livenessTypingArmedThisBatch)
      return;
    if (!typing) return;
    livenessTypingArmedThisBatch = true;
    livenessTypingTimer = setTimeout(() => {
      livenessTypingTimer = null;
      // No throttle and no dedupe needed the way a text send needed them: the
      // bubble is idempotent, costs nothing to repeat, and clears itself.
      console.log(`[liveness] ${shortSession(key)} showing typing at ${seconds}s`);
      typing.start();
    }, seconds * 1000);
    livenessTypingTimer.unref?.();
  };
  // A turn that throws gets to none of the places below that stop these, and
  // the bubble was then renewed every four seconds until the next restart.
  modelTurn.atEnd(() => {
    cancelLivenessTyping();
    typing?.stop();
  });

  // Serialize explicit CLI messages with the final answer.
  const interimTexts: TurnSend[] = [];
  let notesOnTheWay: Promise<void> = Promise.resolve();
  let acknowledgment: ReturnType<typeof workAck> | undefined;
  const sendNote = (text: string): void => {
    acknowledgment?.close();
    notesOnTheWay = notesOnTheWay.then(async () => {
      try {
        typing?.stop();
        const delivery = await deliverReply(
          {
            to: isGroup ? first.chatGuid : chatIdFromKey(key),
            isGroup,
            text,
            chatGuid: first.chatGuid,
            grok: grokTurn,
            website: repliesOnWebsite(turn.webTurn) ? key : undefined,
          },
          config,
          echoes,
        );
        const atMs = Date.now();
        for (const text of delivery.sentChunks) interimTexts.push({ atMs, text });
        log.info("send", "note sent ahead of the reply", {
          session: key,
          chars: text.length,
          sent: delivery.sent,
          ...(delivery.errors.length > 0 ? { errors: delivery.errors.join("; ") } : {}),
        });
        // The turn is still working: the bubble comes back until the reply.
        typing?.start();
      } catch (err) {
        log.error("send", "a note ahead of the reply could not be sent", {
          session: key,
          err: (err as Error).message,
        });
      }
    });
  };

  // Replies are plain (un-threaded) by default; callers pass an explicit
  // anchor when the model opted into threading for that reply.
  const sendDeliver = async (
    text: string,
    lastInboundMs: number,
    threadAnchor: string | null = null,
  ): Promise<void> => {
    await notesOnTheWay;
    // Stop the typing bubble RIGHT before the outbound goes on the wire.
    // The sent message clears the bubble on the receiver's end anyway, but
    // doing it here means we don't keep pulsing imsg during the deliver
    // round-trip — and if the deliver fails partway, the bubble stops
    // instead of lingering through the failure.
    typing?.stop();
    const delivery = await deliverReply(
      {
        to: isGroup ? first.chatGuid : chatIdFromKey(key),
        isGroup,
        text,
        chatGuid: first.chatGuid,
        replyTo: isGroup && threadAnchor ? threadAnchor : undefined,
        turnId: mirrorTurn || callVoice ? turn.id : undefined,
        // Spoken only if this turn began on the call (sessions/call-binding.ts).
        sessionKey: spokenSessionFor(key, callVoice),
        grok: grokTurn,
        website: repliesOnWebsite(turn.webTurn) ? key : undefined,
      },
      config,
      echoes,
    );
    // Did the reply carry the capability we offered? Checked against the
    // text actually sent, never against the model's own account of itself.
    // Only on a successful send: a reply that failed to deliver told nobody
    // anything, and marking it delivered would burn the one chance.
    if (turn.pendingOffer && delivery.sent > 0) {
      if (confirmDelivery(key, turn.pendingOffer, text, offerDeps(turn))) turn.pendingOffer = null;
    }
    if (turn.heldPage && delivery.sent > 0 && text.includes(`/i/${turn.heldPage.id}`))
      turn.heldPage = null;
    if (delivery.errors.length > 0)
      log.error("send", "delivery errors", {
        session: key,
        errors: delivery.errors.join("; "),
      });
    if (delivery.silenced)
      console.log(`[outbound] ${shortSession(key)} silenced (sanitizer collapsed reply)`);
    // A sent reply and a chosen silence both settle the burst; only a failed
    // send leaves it owed (settleBurst in cron/retry-marker.ts).
    if (deliverySettles(delivery)) {
      state.upsertSession({
        sessionKey: key,
        claudeSessionId: turn.claudeSessionId,
        chatGuid: first.chatGuid,
        isGroup: isGroup ? 1 : 0,
        lastInboundMs,
        lastOutboundMs: Date.now(),
      });
      // Any inbound-retry cron queued by an earlier failed attempt at this
      // burst is now stale. Letting it fire would re-invoke the model on a
      // resolved failure and send a second reply.
      settleBurst(state, deps.crons, key);
    }
    if (mirrorTurn && delivery.sent === 0) {
      await deps.mirrorLifecycle?.onSettled(turn.id, delivery.silenced ? "silent" : "error");
    }
    if (delivery.sent === 0 && delivery.errors.length > 0) {
      // Is this a content/permanent error (e.g. CLI arg parse failure from
      // newlines in the text) or a recoverable one (bridge wedge, timeout)?
      // Recoverable → stash to outbox, next turn/sweeper can flush it after
      // the bridge heals. Permanent → do NOT stash — the same text will keep
      // failing forever. Schedule a retry cron that re-invokes the model with
      // the error so it can reformat and try again.
      const allPermanent = delivery.errors.every((e) => isPermanentSendError(e));
      if (allPermanent) {
        scheduleLostReplyResend(deps.crons, key, {
          replyText: text,
          error: delivery.errors.join("; "),
        });
        // Still advance lastOutboundMs so the sweeper doesn't ALSO fire for
        // this failure (the inbound-retry chain owns it now).
        state.upsertSession({
          sessionKey: key,
          claudeSessionId: turn.claudeSessionId,
          chatGuid: first.chatGuid,
          isGroup: isGroup ? 1 : 0,
          lastInboundMs,
          lastOutboundMs: Date.now(),
        });
        console.warn(
          `[outbound] ${shortSession(key)} permanent send error (${delivery.errors[0]?.slice(0, 80) ?? "none"}) — not stashing to outbox, scheduled retry for model to reformat`,
        );
      } else {
        // Hard send failure — the bounded retry inside sendMessage already
        // tried, and the supervisor owns relaunching. Stash the reply so the
        // next turn / sweeper
        // can flush it instead of re-invoking the model on the same backlog
        // and producing a different reply. See pending_outbox in store.ts.
        state.putOutbox({
          sessionKey: key,
          replyText: text,
          chatGuid: first.chatGuid,
          isGroup: isGroup ? 1 : 0,
          service: first.service === "SMS" ? "SMS" : "iMessage",
          nowMs: Date.now(),
        });
        state.recordError(key, "send_failed", Date.now());
        console.warn(
          `[outbound] ${shortSession(key)} → outbox (${text.length}ch, ${delivery.errors[0]?.slice(0, 80) ?? "no err"})`,
        );
      }
    }
    if (delivery.sent > 0) {
      console.log(
        `[outbound] ${shortSession(key)} → sent  ${delivery.sent} chunk${delivery.sent === 1 ? "" : "s"}`,
      );
      // Brown-nose trigger: a fresh exchange just finished. The ghost
      // gets a deferred look so it can plant a future hook based on
      // what was just discussed. Deferred 60-120s so any rapid
      // follow-up lands first. Guest/vouched conversations are never
      // ghost-outreach targets (the observer also excludes them; this is
      // the cheap first line).
      // The text transcript does not contain a spoken reply.
      // A call reaches them through its own end-of-call path.
      const texted = delivery.medium !== "voice";
      const inTask = taskOf(key) !== null;
      if (!guest && texted && !inTask) deps.ghostObserver?.onMainReplied(key);
      // Persona-file maintainer: same trigger shape (60-120s deferred,
      // dedup'd per session). Updates persona/people/<handle>.md (DMs)
      // or persona/groups/<slug>.md (groups). Runs regardless of
      // brown-nose state — memory hygiene is decoupled from proactive
      // outreach. Skipped for guest tiers: conversation-scoped memory only.
      // What someone says in a task is about them as much as what they text.
      if (!guest && texted) deps.personMaintainer?.onMainReplied(conversationKey(key));
      // Ideations: same trigger and the same exclusions. The observer itself
      // admits only configured people in one-to-one iMessage chats.
      if (!guest && texted && !inTask) deps.ideationObserver?.onMainReplied(key);
    }
  };

  /**
   * Tool-only turn: the model sent its reply entirely through tool calls
   * (send_attachment, etc.) and has no text. Nothing to deliver here, but
   * we still persist the session so the thread stays warm.
   *
   * CRITICAL: bump lastOutboundMs to "now" even though we sent no text.
   * The harness DID process this inbound — either via tool calls
   * (send_attachment, send_message) or by the model choosing to stay
   * silent. Either way, the sweeper must not see this session as still
   * owing a reply, or it'll spin in a recovery loop forever and re-spam
   * operator alerts every cycle (this exact pattern hit two recipients
   * after their bursts — the model silenced on recovery, lastOutbound
   * never advanced, sweep kept re-firing).
   */
  const settleWithoutText = async (lastInboundMs: number): Promise<void> => {
    await notesOnTheWay;
    state.upsertSession({
      sessionKey: key,
      claudeSessionId: turn.claudeSessionId,
      chatGuid: first.chatGuid,
      isGroup: isGroup ? 1 : 0,
      lastInboundMs,
      lastOutboundMs: Date.now(),
    });
    // Tool-only path skips sendDeliver, which is normally where typing
    // gets stopped. Drop it explicitly so the bubble doesn't linger
    // after a tool-only turn (e.g. one that ends with send_attachment).
    typing?.stop();
    // Burst handled (via tools or deliberate silence) — same staleness
    // rule as the delivered path: drop any queued inbound retries.
    settleBurst(state, deps.crons, key);
    console.log(`[outbound] ${shortSession(key)} tool-only (no text reply)`);
    if (mirrorTurn) await deps.mirrorLifecycle?.onSettled(turn.id, "tool-only");
    callVoice?.onTurnSettled(turn.id, "tool-only");
  };

  /** One safety net per live request, shared by any folded follow-ups.
   *  Tool sends and attachments bypass sendNote and mark the session instead. */
  const startWorkAck = (text: string, startedAtMs: number): void => {
    if (
      !turn.catchUp &&
      !guest &&
      !isGroup &&
      !mirrorTurn &&
      !callVoice &&
      !grokTurn &&
      first.service === "iMessage" &&
      needsWorkAck(text)
    ) {
      acknowledgment = workAck(
        modelTurn.signal,
        () =>
          (state.getSession(key)?.lastOutboundMs ?? 0) >= startedAtMs ||
          !!modelTurn.sends?.read().length ||
          peekPending(key, config.paths.data_dir).length > 0,
        sendNote,
      );
    }
  };

  return {
    typing,
    armLivenessTyping,
    cancelLivenessTyping,
    sendNote,
    sendDeliver,
    settleWithoutText,
    startWorkAck,
    /** The safety net above, once one is set. */
    acknowledgment: () => acknowledgment,
    /** Until every note given to `sendNote` so far is out. */
    notesOut: () => notesOnTheWay,
    /** What this turn has put in the chat before its reply, oldest first. */
    sentSoFar: (): TurnSend[] =>
      [...interimTexts, ...(modelTurn.sends?.read() ?? [])].sort((a, b) => a.atMs - b.atMs),
  };
}
