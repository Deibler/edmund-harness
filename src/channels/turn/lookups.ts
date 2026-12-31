/** What a turn reads before it is written: files, speech, links, the thread, and what recall finds. */
import { injectIntoRunningTurn } from "../../claude/warm-pool.ts";
import { enrichInboundMedia } from "../../imessage/transcribe-inbound.ts";
import { isVideoPath } from "../../media/media-kind.ts";
import { AUTO_TRANSCRIBE_MAX_DURATION_S, sttBackend } from "../../media/transcribe.ts";
import { describeVideo } from "../../media/video-probe.ts";
import type { AutoRecallResult } from "../../memory/auto-recall.ts";
import { copyReceivedAttachments } from "../../persona/copy-received.ts";
import { isMirrorSession } from "../../sessions/key.ts";
import { chatGuidsForSession } from "../../sessions/session-scope.ts";
import { lateSuggestion, takeSuggestion } from "../../skills/suggest.ts";
import { log, shortSession } from "../../util/log.ts";
import { prefetchLinks } from "../../web/link-prefetch.ts";
import { lateSkillSuggestionNote } from "../envelope.ts";
import { buildHistoryBundle, buildReplyContext } from "../history.ts";
import { passesGroupRegate } from "./admission.ts";
import { inboundQueryText } from "./inbound-text.ts";
import { settledNamedIn, topicsForIn, websiteOfferIn } from "./notes.ts";
import type { Pass, Turn } from "./state.ts";

/**
 * True if `p` is a file the runner should try to embed inline as a Claude
 * image content block. HEIC is supported — the runner converts via sips
 * before encoding. Videos / docs / anything else goes through Read or
 * analyze_video instead.
 */
function isInlineImageCandidate(p: string): boolean {
  return /\.(jpe?g|png|gif|webp|heic|heif|tiff|bmp)$/i.test(p);
}

/** Cap a video's speech transcript inside the Attachments annotation. The
 *  FULL transcript still feeds the group mention re-gate; this only bounds
 *  the envelope line for podcast-y clips. */
function clipForEnvelope(transcript: string, max = 700): string {
  const t = transcript.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}… (truncated — transcribe_audio for the rest)`;
}

/**
 * Whether a turn gets automatic recall. Guest tiers get conversation-scoped
 * memory ONLY — no semantic recall over the operator's message history,
 * however chat-scoped the query. Call turns skip it too: each spoken reply
 * waited on it (~0.6 s on the first live calls), and the model can still
 * search when it needs to. Only the first iteration of a batch recalls.
 */
export function wantsAutoRecall(turn: { iter: number; guest: boolean; onCall: boolean }): boolean {
  return turn.iter === 0 && !turn.guest && !turn.onCall;
}

/** The real result type, not a local copy. Three structural copies of it
 *  existed and adding a field to the source silently dropped it at each —
 *  a subset stays assignable, so the compiler never complains. */
function emptyRecall(): AutoRecallResult {
  return {
    senderInChat: [],
    recent: [],
    deep: [],
    senderInChatLines: [],
    recentLines: [],
    deepLines: [],
    timeScoped: [],
    timeScopedLines: [],
    timeScopeLabel: null,
    skillSuggestions: [],
    embedMs: 0,
    searchMs: 0,
  };
}

/** Everything a pass needs that can be asked for at once. What is still out is handed on as a promise. */
export async function gatherInbound(turn: Turn, pass: Pass) {
  const { key, first, isGroup, session, guest, callVoice, sandboxPath, deps } = turn;
  const { config } = deps;
  const { iter, messages, cleaned, coldStart } = pass;
  const sessionNames = config.identity.names;

  // Per-turn enrichment fan-out: copy attachments, transcribe audio, and
  // prefetch URLs are all independent and all I/O-bound. Run them
  // concurrently — Whisper alone can take 2-5s, link prefetch up to 8s,
  // and copyReceivedAttachments can stall on iCloud-staged HEICs. The
  // serial version paid the sum of all three. Promise.all pays the max.
  //
  // Transcribe takes the ORIGINAL attachment paths (var/folders/...), not
  // the sandbox copies — so it doesn't depend on copyReceivedAttachments
  // finishing first. Same for prefetchLinks (reads message text only).
  const emptyEnrichment = {
    transcripts: new Map<string, string>(),
    probes: new Map(),
    failed: [] as string[],
  };
  const mediaEnrichPromise =
    config.behavior.transcribe_inbound_audio && sttBackend(config) !== null
      ? (() => {
          const seeded = new Set<string>();
          for (const m of cleaned) {
            for (const p of Object.keys(m.attachmentTranscripts)) seeded.add(p);
          }
          const missing = cleaned.flatMap((m) => m.attachments).filter((p) => !seeded.has(p));
          return missing.length > 0
            ? enrichInboundMedia(missing, config)
            : Promise.resolve(emptyEnrichment);
        })()
      : Promise.resolve(emptyEnrichment);
  // History bundle: segments the recent conversation, picks the active
  // thread, classifies the invocation, and produces both rendered lines
  // and a scope descriptor. Computed once per turn (iter==0 only — coalesce
  // turns ride the same `claude --resume` session and already have the
  // prior turn's history in their conversation context).
  const historyBundle =
    iter === 0 && !isMirrorSession(key)
      ? buildHistoryBundle(
          first,
          cleaned,
          coldStart,
          isGroup,
          session?.lastOutboundMs ?? 0,
          deps,
          key,
        )
      : { lines: [], scope: undefined, invocation: undefined, catchUpNudge: undefined };

  const eligible = wantsAutoRecall({ iter, guest: Boolean(guest), onCall: Boolean(callVoice) });
  const autoRecallFn = eligible ? deps.autoRecall : undefined;
  // Typed messages start both lookups immediately. Only missing speech
  // waits for the same transcription already needed by the envelope.
  const preparedMedia = mediaEnrichPromise.then((media) => {
    const transcripts = new Map(media.transcripts);
    // Apple's transcription wins when both sources have the same recording.
    for (const m of cleaned) {
      for (const [path, t] of Object.entries(m.attachmentTranscripts)) {
        if (t.trim()) transcripts.set(path, t);
      }
    }
    // Do not look up or mark memories for speech addressed to someone else.
    const addressed =
      !isGroup ||
      passesGroupRegate(messages, transcripts.values(), sessionNames, media.failed.length);
    const queryText = eligible && addressed ? inboundQueryText(cleaned, transcripts) : "";
    return { ...media, transcripts, addressed, queryText };
  });
  const query = preparedMedia.then((media) => media.queryText).catch(() => "");
  const suggestPromise: Promise<string[]> =
    deps.suggestSkills && eligible
      ? query
          .then((text) =>
            text ? deps.suggestSkills!(key, text, historyBundle.lines.slice(-2)) : [],
          )
          .catch(() => [])
      : Promise.resolve([]);
  // Auto-recall embed: kick off in parallel with the I/O fan-out below
  // instead of awaiting it serially before runClaude. The embed call is
  // an HTTPS round-trip (100-500ms typical, 1-2s on cold TLS) — running
  // it concurrently with attachments/transcription/prefetch costs nothing
  // and removes that latency from the critical path. Same trade-off as
  // prefetchLinks: if the post-transcribe gate fires we pay for an
  // unused embed, but the parallelism win on every other turn dominates.
  const autoRecallPromise: Promise<AutoRecallResult> = autoRecallFn
    ? (async () => {
        const queryText = await query;
        if (queryText.length === 0) return emptyRecall();
        try {
          const senderForRecall = isGroup ? (first.fromHandle ?? null) : null;
          return await autoRecallFn(
            first.chatGuid,
            queryText,
            senderForRecall,
            key,
            historyBundle.shownSinceMs,
            coldStart,
          );
        } catch (err) {
          console.warn(`[recall] auto-recall failed: ${(err as Error).message}`);
          return emptyRecall();
        }
      })()
    : Promise.resolve(emptyRecall());
  const [
    { copied: inboundAttachmentMap, pending: pendingAttachments },
    mediaEnrichment,
    linkContext,
  ] = await Promise.all([
    copyReceivedAttachments(sandboxPath, cleaned),
    preparedMedia,
    prefetchLinks(cleaned.map((m) => m.text)),
  ]);

  // Strip pending source paths from each message's attachments array so
  // buildEnvelope doesn't render dead `/var/folders/.../TemporaryItems/...`
  // references that the model can't actually open. The pending count is
  // surfaced separately in the envelope header so the model knows the
  // user TRIED to send something — it just hasn't materialized yet.
  if (pendingAttachments.length > 0) {
    const pendingSet = new Set(pendingAttachments);
    for (let i = 0; i < cleaned.length; i++) {
      const m = cleaned[i]!;
      const surviving = m.attachments.filter((p) => !pendingSet.has(p));
      if (surviving.length !== m.attachments.length) {
        cleaned[i] = { ...m, attachments: surviving };
      }
    }
  }

  const { transcripts } = mediaEnrichment;

  // Video annotations for the envelope's Attachments line: metadata from
  // ffprobe plus the speech transcript — so a video arrives as substance
  // ("0:14 · 1080×1920 · h264+aac · 18 MB — speech: …"), not a bare path
  // the model has to guess about.
  const attachmentNotes = new Map<string, string>();
  for (const m of cleaned) {
    for (const p of m.attachments) {
      if (!isVideoPath(p) || attachmentNotes.has(p)) continue;
      const probe = mediaEnrichment.probes.get(p);
      const t = transcripts.get(p);
      const meta = probe ? describeVideo(probe) : "video file";
      let speech = "";
      if (t) speech = ` — speech: "${clipForEnvelope(t)}"`;
      else if (probe && !probe.hasAudio) speech = " — no audio track";
      else if (probe?.durationS && probe.durationS > AUTO_TRANSCRIBE_MAX_DURATION_S)
        speech = " — too long for auto-transcription; transcribe_audio(async:true) gets the speech";
      attachmentNotes.set(
        p,
        `[video: ${meta}${speech} · analyze_video can watch it; read_skill("video") for frame/edit/send recipes]`,
      );
    }
  }

  // Resolve parent messages for threaded replies. When someone replies to
  // an older message ("edmund explain this" under an image), we want the
  // model to see that image + the parent text, not just the reply body.
  // (Synchronous chat.db reads; left after the await block because it
  // needs the sandboxed attachment paths from copyReceivedAttachments.)
  const replies = buildReplyContext(cleaned, sandboxPath, deps);

  const imagePathSet = new Set<string>();
  for (const dest of inboundAttachmentMap.values()) {
    if (isInlineImageCandidate(dest)) imagePathSet.add(dest);
  }
  for (const { attachmentPaths } of replies.values()) {
    for (const p of attachmentPaths) {
      if (isInlineImageCandidate(p)) imagePathSet.add(p);
    }
  }
  const inboundImagePaths = [...imagePathSet];

  return {
    historyBundle,
    eligible,
    suggestPromise,
    autoRecallPromise,
    inboundAttachmentMap,
    pendingAttachments,
    linkContext,
    addressed: mediaEnrichment.addressed,
    /** What the messages said, spoken words included. */
    said: mediaEnrichment.queryText,
    transcripts,
    attachmentNotes,
    replies,
    inboundImagePaths,
  };
}

export type Gathered = Awaited<ReturnType<typeof gatherInbound>>;

/** What is known about what they said, read once the messages are known to be for the assistant. */
export async function lookUp(turn: Turn, pass: Pass, gathered: Gathered) {
  const { key, isGroup, guest, callVoice, mirrorTurn, deps } = turn;
  const { chatDb, contacts } = deps;
  const { iter, cleaned } = pass;
  const { eligible, suggestPromise, autoRecallPromise, transcripts, inboundImagePaths, said } =
    gathered;

  // Auto-recall results: awaited here but kicked off in parallel with the
  // attachments/transcription/links fan-out in gatherInbound. By the time we reach
  // this point the embed has usually already resolved.
  const recallResult = await autoRecallPromise;
  if (recallResult.error) {
    log.warn("recall", "recall could not run for this message; replying without it", {
      session: shortSession(key),
      err: recallResult.error,
    });
  }
  // By name, where recall is by likeness. Only on a message that just came
  // in (the same condition as recall), and never for a guest.
  const settledNote = eligible ? settledNamedIn(deps, key, said) : undefined;
  const topicsNote =
    eligible && iter === 0 ? topicsForIn(deps, key, said, !turn.claudeSessionId) : undefined;
  // Not after an outage: "at work now" is no longer true of what waited.
  const websiteOffer =
    iter === 0 && !isGroup && !guest && !callVoice && !mirrorTurn && !turn.catchUp
      ? websiteOfferIn(deps, key, () => ({
          messages: cleaned,
          hasPicture: inboundImagePaths.length > 0,
          chatGuids: chatGuidsForSession(key, chatDb, contacts),
        }))
      : undefined;
  if (!guest && !callVoice && transcripts.size) {
    for (const m of cleaned) {
      const voice = inboundQueryText([{ ...m, text: "" }], transcripts);
      if (voice) deps.personMaintainer?.rememberVoice(m.msgGuid, voice);
    }
  }
  // Only on the first model iteration: a tool-using turn loops through here
  // several times, and re-suggesting the same skill on each pass would read
  // as nagging to a model that has already decided against it.
  // The suggester's answer, if it has come; one still out goes to the
  // running turn at its next tool step (src/skills/suggest.ts).
  let skillSuggestions: string[] = [];
  let lateSkills: { poke: () => void; end: () => void } | null = null;
  if (iter === 0) {
    const taken = await takeSuggestion(suggestPromise);
    skillSuggestions = [...new Set([...taken.names, ...recallResult.skillSuggestions])].slice(0, 3);
    if (taken.late) {
      const named = new Set(skillSuggestions);
      lateSkills = lateSuggestion({
        late: taken.late.then((names) => names.filter((n) => !named.has(n))),
        sessionKey: key,
        note: lateSkillSuggestionNote,
        inject: (text) => injectIntoRunningTurn(key, text),
      });
    }
  }

  return { recallResult, settledNote, topicsNote, websiteOffer, skillSuggestions, lateSkills };
}

export type Found = Awaited<ReturnType<typeof lookUp>>;
