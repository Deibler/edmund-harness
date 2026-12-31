import type { OperatorAlert } from "../alerts/operator-alert.ts";
import { isBargeIn } from "../channels/barge-in.ts";
import { type SessionPipeline, leftUnanswered } from "../channels/pipeline.ts";
import { toPendingEntry, writePending } from "../channels/session-queue.ts";
import { shouldAccept } from "../channels/turn/admission.ts";
import { showToRunningTurn } from "../claude/mid-turn.ts";
import { injectIntoRunningTurn } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import type { AddressChecker } from "../gating/address-check.ts";
import type { guestGateFor } from "../gating/allowlist.ts";
import { ChipIn } from "../gating/chip-in.ts";
import type { GuestStore } from "../guests/store.ts";
import type { ChatDb } from "../imessage/db.ts";
import { getGroupParticipants } from "../imessage/participants.ts";
import { lookupReplyContext } from "../imessage/reply-lookup.ts";
import type { InboundMessage } from "../imessage/types.ts";
import { startWatcher } from "../imessage/watcher.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import { type SessionKey, sessionKeyFor } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import type { WatchRuntime } from "../watch/runtime.ts";
import type { WebChannel } from "../webchat/channel.ts";
import { mediumWhileRunning } from "../webchat/note.ts";
import type { CatchUp } from "./catchup.ts";
import { operatorCommand } from "./operator-commands.ts";

/** Where the watcher is in chat.db, by rowid. */
export const CURSOR_KEY = "imessage_rowid";

/** From a new row in chat.db to the turn that answers it. */
export function wireInbound(d: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  echoes: EchoCache;
  alert: OperatorAlert;
  guests: GuestStore;
  guestGate: ReturnType<typeof guestGateFor>;
  activeSessions: Set<SessionKey>;
  turnControllers: Map<SessionKey, AbortController>;
  pipeline: SessionPipeline;
  website: WebChannel | null;
  watchRuntime: WatchRuntime;
  /** Have the embedding model loaded before a message's recall needs it. */
  recall: { warm: () => void };
  addressChecker: AddressChecker;
  catchUp: CatchUp | null;
}) {
  const { config, state, chatDb, contacts, echoes, alert, guests, guestGate } = d;
  const { activeSessions, turnControllers, pipeline, website, watchRuntime, recall } = d;
  const { addressChecker, catchUp } = d;

  /**
   * Hand a message to its session: shown to a turn already running there
   * (and parked behind it), or queued for a turn of its own. Shared by texts
   * and FaceTime utterances, so a caller's words take exactly the path a
   * text would: mid-turn showing, barge-in and coalescing included.
   */
  const deliverToSession = (key: SessionKey, msg: InboundMessage): void => {
    if (leftUnanswered(key, msg)) return;
    if (activeSessions.has(key)) {
      const bargeIn = isBargeIn(msg.text);
      // Shown to the running turn at its next tool step, so the model can
      // answer it now instead of when the turn ends (mid-turn.ts). Parked as
      // well: the turn's end drops it if the model saw it, and answers it if
      // not or if the turn failed.
      // With coalescing off the next turn owns this message unconditionally.
      // Injecting it as well would ask for two answers.
      const shown =
        bargeIn || !config.behavior.coalesce_pending
          ? null
          : showToRunningTurn(key, msg, {
              label: (handle) => contacts.label(handle),
              parent: (guid) => lookupReplyContext(chatDb, guid, msg.chatGuid),
              inject: injectIntoRunningTurn,
              medium: mediumWhileRunning(msg, website?.isAnswering(key) ?? false),
            });
      writePending(key, msg, config.paths.data_dir, shown ?? undefined);
      // Barge-in: a clear cancel/redirect aborts the in-flight turn NOW
      // instead of letting doomed work finish (or a slow tool chain run
      // minutes past a "stop"). The abort path disposes the old batch
      // (ack-covered — user superseded it) and handleBatch's finally
      // re-enqueues this parked message as its own fresh turn, so the
      // model answers the cancel/pivot in seconds.
      if (bargeIn) {
        const controller = turnControllers.get(key);
        if (controller && !controller.signal.aborted) {
          console.log(
            `[barge-in] aborting in-flight turn for ${key}: "${(msg.text ?? "").slice(0, 80)}"`,
          );
          controller.abort(`user barge-in: ${(msg.text ?? "").slice(0, 80)}`);
        }
      }
      // With the coalesce gate on, the parked message is folded into the
      // current turn's reply (or re-enqueued by the gate if the model
      // keeps its draft). With the gate off, fall back to legacy behavior:
      // it becomes the next proper turn.
      if (config.behavior.coalesce_pending) {
        return;
      }
    }
    // A new turn's recall runs when the debounce window closes; load the
    // embedding model meanwhile if it was released (embed-provider.ts warm).
    recall.warm();
    pipeline.enqueue(key, msg);
  };

  // Everything after the gate: which session owns the message, durable ack,
  // park-or-enqueue. It never moves the watcher cursor; the watcher does,
  // once this returns. The address check calls it too, for an un-named group
  // message the models judged to be for the assistant, after the cursor has moved on.
  // Not through routeAccepted: nobody is waiting for this, so there is no
  // routing record and no durable ack for recovery to answer it from later.
  const chipIn = new ChipIn({
    config,
    chatDb,
    busy: (msg) => activeSessions.has(sessionKeyFor(msg, contacts)),
    join: (msg) => {
      const key = sessionKeyFor(msg, contacts);
      if (!leftUnanswered(key, msg)) pipeline.enqueue(key, msg);
    },
  });

  const routeAccepted = (msg: InboundMessage): void => {
    const key = sessionKeyFor(msg, contacts);
    website?.textArrived(key, msg.timestampMs);

    if (operatorCommand(key, msg, { config, echoes, watchRuntime })) return;

    // Record which session owns this row so chat-scoped recovery / catch-up
    // (which share the physical DM thread) never replay a Wolf message into
    // edmund or vice-versa.
    state.recordRouting(msg.rowId, key);
    // Durable ack BEFORE the cursor can advance: until a turn answers this
    // row (handleBatch clears acks it covered), state.db holds enough to
    // rebuild it. A daemon killed inside the debounce window used to lose
    // the row forever (cursor already past it, no other durable record —
    // the 2026-07-19 10:21 incident); boot now replays ack survivors
    // through the catch-up coalescer. Throws propagate so the cursor stays
    // put and the watcher retries the row.
    if (config.behavior.durable_pending_ack) {
      state.writeInboundAck(msg.rowId, key, JSON.stringify(toPendingEntry(msg)));
    }
    // A chat still waiting for its boot catch-up turn takes this message into
    // that turn: routed on its own it could run first, answering the newest
    // message before the older backlog.
    if (catchUp?.absorb(key, msg)) return;
    deliverToSession(key, msg);
  };

  /** Follow chat.db from `startCursor` on. Returns what stops it. */
  const watch = (startCursor: number): (() => void) =>
    startWatcher({
      chatDb,
      chatDbPath: config.paths.chat_db,
      startCursor,
      source: config.imessage_watcher.source,
      onMessage: (msg) => {
        // Vouching: any traffic in a registered group — mentioned or not —
        // records every participant as vouched (co-membership is the
        // credential, not being replied to). Best-effort; a chat.db read
        // failure must not stall the inbound path.
        if (config.guest_access.enabled && msg.isGroup && !msg.fromMe) {
          const registered =
            config.allowlist.groups.length === 0 || config.allowlist.groups.includes(msg.chatGuid);
          if (registered) {
            try {
              guests.recordVouches(
                [msg.fromHandle, ...getGroupParticipants(chatDb, msg.chatGuid)].filter(Boolean),
                msg.chatGuid,
              );
            } catch (err) {
              console.warn(`[guest] vouch recording failed: ${(err as Error).message}`);
            }
          }
        }
        // Cursor only advances AFTER we've successfully accepted-and-routed the
        // row. If shouldAccept rejects it, that's still a definitive disposition
        // (drop), so advance. If pipeline.enqueue / writePending throws, we
        // leave the cursor in place — the next drain will retry the same row
        // and the watcher's onConsecutiveErrors alert will fire if it keeps
        // failing. Prevents the "silent message loss on enqueue failure" bug.
        if (!shouldAccept(msg, config, echoes, guestGate)) {
          if (!addressChecker.consider(msg, routeAccepted)) chipIn.consider(msg);
          state.setCursor(CURSOR_KEY, msg.rowId);
          return;
        }
        routeAccepted(msg);
        state.setCursor(CURSOR_KEY, msg.rowId);
      },
      onError: (err) => console.error("[watcher] error", err),
      onConsecutiveErrors: (count, lastError) => {
        void alert.notify({
          category: "watcher: inbound handler failing repeatedly",
          error: `${count} consecutive onMessage failures (rows are being dropped); last: ${
            lastError instanceof Error ? lastError.message : String(lastError)
          }`,
        });
      },
    });

  return { deliverToSession, watch, stopChipIn: () => chipIn.stop() };
}
