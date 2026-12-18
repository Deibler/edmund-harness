# Edmund Harness — Intelligence degradation audit

**December 18, 2026** · Working tree based on `ee6d8fe` · Read-only review

The most consequential finding is that scheduled and proactive runs can leave Edmund without the personal profile he normally uses to answer someone. See the [fixes and regression tests](intelligence-degradation-fixes-2026-12-18.md) for the subsequent changes.

Edmund's [stated role](../README.md#what-is-different-about-this) is to learn how each person works, remember previous decisions, follow through on work, and reach out appropriately while keeping conversation costs manageable. This audit asks whether each optimization preserves those capabilities.

The review covered source code, tests, architecture documents, issue history and controlled reproductions. This report describes behavior before the fixes.

## How to interpret the findings

The second pass checked each original claim against source comments, tests, documented behavior and relevant commit history. The numbers preserve the original review's ordering. Finding 17 came from the second pass. Severity ranks potential impact when a path is reached. It does not imply that all paths are equally common.

- **Reproduced** means harness functions or extracted branches demonstrated the behavior with controlled inputs and simulated dependencies. No real messages, jobs or model calls were sent.
- **Conditional** identifies a required configuration, event ordering or backend. **Design limitation** identifies the cost of an intentional rule where evidence does not justify calling the rule itself a regression.

I use *regression* only where history supports a change in behavior. The rest are implementation gaps, interactions between features, or documented tradeoffs. The [repair order](#repair-order) prioritizes restoring the right context without undoing cost controls, privacy boundaries or duplicate suppression.

## Executive summary

| # | Issue | Severity | Evidence |
|---|---|---|---|
| 1 | [Scheduled tasks can replace a saved DM profile with an empty one](#1-scheduled-tasks-can-replace-a-saved-dm-profile-with-an-empty-one) | Critical | Synthetic profile and scheduled turn |
| 2 | [Corrected information remains in the system prompt](#2-corrected-information-remains-in-the-system-prompt) | Critical | Snapshot and archive comparison |
| 3 | [Consolidation treats retracted information as valid evidence](#3-consolidation-treats-retracted-information-as-valid-evidence) | Critical | Archive selector replay |
| 4 | [Memories can fall outside both the prompt and automatic recall](#4-memories-can-fall-outside-both-the-prompt-and-automatic-recall) | High | Rendering and retrieval |
| 5 | [A failed follow-up can send an obsolete answer and cancel recovery](#5-a-failed-follow-up-can-send-an-obsolete-answer-and-cancel-recovery) | High | Reproduced |
| 6 | [Changed decisions can be silently rejected](#6-changed-decisions-can-be-silently-rejected) | Design limitation | Intentional protection, revision suppression reproduced |
| 7 | [Similar names and different numbers retrieve incorrect decisions](#7-similar-names-and-different-numbers-retrieve-incorrect-decisions) | High | Reproduced |
| 8 | [Background memory maintenance can miss important messages](#8-background-memory-maintenance-can-miss-important-messages) | High | Controlled timing tests |
| 9 | [Personal memories can fragment across contact identities](#9-personal-memories-can-fragment-across-contact-identities) | High | Path reproduction |
| 10 | [Voice messages receive less memory and skill support](#10-voice-messages-receive-less-memory-and-skill-support) | High | Text and voice inputs compared |
| 11 | [Messages arriving mid-turn lose conversational context](#11-messages-arriving-mid-turn-lose-conversational-context) | High | Reproduced with different parents |
| 12 | [Cross-channel recall excludes unseen messages](#12-cross-channel-recall-excludes-unseen-messages) | Medium | Reproduced |
| 13 | [Isolated scheduled tasks interfere with conversation memory](#13-isolated-scheduled-tasks-interfere-with-conversation-memory) | Medium | Shared state reproduced, handoff code traced |
| 14 | [Full memory rewrites can silently discard deadlines](#14-full-memory-rewrites-can-silently-discard-deadlines) | Medium | Reproduced in both DMs and groups |
| 15 | [Codex can lose recent conversation history after a persona edit](#15-codex-can-lose-recent-conversation-history-after-a-persona-edit) | High | Conditional, reproduced with a simulated CLI |
| 16 | [Some Codex processes inherit the wrong context window](#16-some-codex-processes-inherit-the-wrong-context-window) | Medium | Conditional, argument construction checked |
| 17 | [A memory tool can report the wrong prompt coverage](#17-a-memory-tool-can-report-the-wrong-prompt-coverage) | Medium | Synthetic profile |

## 1. Scheduled tasks can replace a saved DM profile with an empty one

**Critical · Reproduced with a synthetic profile**

**Purpose.** Reusing a stable prompt avoids paying to rewrite the conversation cache every time background maintenance updates a note. [The freeze design](../src/model/subject-freeze.ts#L1-L24) explicitly gives corrections priority over savings.

Edmund keeps a frozen copy of each person's profile in the conversation's system prompt. It contains preferences, operating principles, prior decisions, and ongoing work.

**What fails.** When a scheduled task runs inside the same conversation, the scheduler identifies itself as the sender and supplies a null sender handle. Proactive wake-ups take a similar path. The profile loader finds no person. The prompt-freezing logic interprets the empty result as evidence that the information it previously showed has been removed. It saves an empty profile under the same conversation key.

When the person returns, the harness sees the real profile as a collection of additions. It keeps the empty snapshot and supplies only a limited block of supplemental notes. The empty string overrides the live profile when the system prompt is assembled.

**Regression evidence.** Before `e9703fb` (#107), scheduled runs already supplied a null sender, and the previous implementation loaded the person's file from the sender when constructing a prompt. The new failure is persistence across turns. The shared snapshot now records “no sender” as “profile removed” and its hash controls whether the Claude worker is replaced. This changes the prompt copy only. The file on disk is intact.

### Reproduction

I ran the profile preparation and snapshot functions with a synthetic profile and in-memory storage.

| Event | Personal profile in prompt | Supplemental notes |
|---|---:|---:|
| Normal incoming message | 1,892 bytes | 0 bytes |
| Scheduled task runs | 0 bytes | 0 bytes |
| Person messages again | 0 bytes | 916 bytes |
| Person messages again | 0 bytes | 0 bytes |

The first returning message's supplemental notes omitted the person's operating principle. The next message received no supplemental notes. The harness then marks every added line as shown, including lines that did not fit. [The overflow test](../tests/subject-freeze.test.ts#L132-L146) explicitly requires this once-only behavior. The problem is that an intact profile is being routed through a mechanism intended for small additions.

This can make Edmund seem abruptly generic, forget working preferences, lose familiarity with a project, or ask questions he previously knew how to answer. Conversation history and other memory mechanisms can compensate. Jobs that run in their own isolated session bypass this shared snapshot path.

**Recommended fix.** Resolve the person from the canonical conversation identity independently of the event sender. Preserve guest and other access restrictions. Rebuild empty snapshots when a populated live profile exists. Keep the once-only limit for genuine additions. Test both scheduled and proactive runs between two normal messages.

**Source** · [context.ts:78](../src/model/context.ts#L78) · [persona.ts:124](../src/model/persona.ts#L124) · [subject-freeze.ts:81](../src/model/subject-freeze.ts#L81) · [subject-freeze.ts:209](../src/model/subject-freeze.ts#L209) · [scheduler/fire.ts:440](../src/scheduler/fire.ts#L440) · [ghost/fire.ts:328](../src/ghost/fire.ts#L328) · [system-prompt.ts:159](../src/model/system-prompt.ts#L159) · [claude/runner.ts:508](../src/claude/runner.ts#L508) · [worker binding](../src/claude/runner.ts#L933)

## 2. Corrected information remains in the system prompt

**Critical · Snapshot and archive comparison**

**Purpose.** Keep valid historical information available without forcing a costly prompt refresh each time a profile is trimmed. Edmund should also stop treating a cancelled task as active.

**What fails.** The memory system archives information for two different reasons. Some observations move out of the active profile to save space. Others are superseded because they were wrong, cancelled, completed, or replaced.

The prompt-freezing logic discards that distinction. When checking whether a previously displayed memory has been removed, it searches the entire archive. If the old line appears anywhere in that archive, the system considers it safe to retain in the frozen prompt.

For example, a person cancels a project. The maintainer correctly removes the project from active memory and archives it as superseded. The system prompt can continue describing it as active. If the correction consists solely of removing the old line, there may be no replacement note to contradict it.

**Intent check.** The separate [archived decision reader](../src/persona/settled.ts#L117-L136) deliberately excludes superseded entries. The frozen-prompt reader treats them as still valid. A prompt can therefore disagree with the memory tool even after a successful correction.

**Recommended fix.** Preserve archived lines in a frozen prompt only when the archive section explicitly indicates that they moved for space. An explicit supersession should invalidate the affected snapshot.

**Source** · [subject-freeze.ts:185–205](../src/model/subject-freeze.ts#L185-L205) · [archive.ts:432](../src/persona/archive.ts#L432) · [maintainer.ts:885](../src/persona/maintainer.ts#L885)

## 3. Consolidation treats retracted information as valid evidence

**Critical · Archive selector replay**

**Purpose.** Turn past experience into good judgment about a person, even after size limits move older evidence out of the live file.

**What fails.** Consolidation periodically derives durable operating principles from accumulated observations. The archive reader extracts dated observations and discards the headings that explain why those observations were archived.

The consolidation prompt describes the selected observations as information that moved out of the file for space. It explicitly tells the model that archived evidence still counts. That instruction also reaches observations the maintainer had explicitly superseded.

The [group maintenance path](../src/persona/maintainer.ts#L465-L486) uses the same selector with a different instruction prompt.

A cancelled plan, abandoned preference, completed responsibility, or outdated decision can reappear as evidence for a durable behavioral rule. This gives consolidation a way to undo an earlier correction.

**Recommended fix.** Preserve archive provenance throughout consolidation. Exclude superseded observations from positive evidence, or supply them separately as invalidated historical information.

**Source** · [archive.ts:294–323](../src/persona/archive.ts#L294-L323) · [consolidate.ts:436–442](../src/persona/consolidate.ts#L436-L442) · [consolidate.ts:473](../src/persona/consolidate.ts#L473)

## 4. Memories can fall outside both the prompt and automatic recall

**High · Rendering and retrieval**

**Purpose.** Limit recurring context costs and avoid showing the same information twice. The [existing test](../tests/domain-recall.test.ts#L19) intentionally excludes live files because it assumes they are already in the prompt.

**What fails.** The prompt renderer limits the size of personal and group profiles. Automatic recall assumes the entire live profile is already visible and rejects search results originating from those files. Once a profile exceeds its prompt budget, information can fall outside both mechanisms.

A profile can exceed its byte budget. If the renderer drops a dated observation, an explicit file read can still find it, but automatic recall will skip the live file even when that observation is the best match.

**Regression evidence.** Prompt truncation is already [documented](memory-in-view.md#what-was-measured). The specific interaction is that the whole-file assumption in [automatic recall](../src/memory/auto-recall.ts#L21-L27) survived the introduction of bounded prompt copies in `e9703fb`. I checked inclusion in the actual [indexer's chunk format](../src/memory/indexer.ts#L746-L768) and the recall filter.

This compounds finding 1. An empty frozen profile can coexist with a recall system that assumes the profile is visible.

**Recommended fix.** Deduplicate against the information the current model conversation actually received. Allow retrieval of omitted content. Apply visibility filtering before limiting the number of search results so rejected hits do not crowd out useful ones.

**Source** · [subject.ts:55](../src/model/subject.ts#L55) · [auto-recall.ts:66](../src/memory/auto-recall.ts#L66) · [auto-recall.ts:341](../src/memory/auto-recall.ts#L341) · [domain-recall.test.ts:19](../tests/domain-recall.test.ts#L19)

## 5. A failed follow-up can send an obsolete answer and cancel recovery

**High · Reproduced with simulated delivery and retry storage**

**Purpose.** Edmund combines messages arriving close together so one answer can address the whole exchange. If a revision fails, the fallback deliberately sends a previous draft to avoid leaving someone waiting. A separate rule cancels retries after a successful answer to prevent duplicate messages.

**What fails.** The fallback sends a draft written for message A with the timestamp of the newer message B. Successful delivery then marks the conversation answered through B and cancels the retry meant to cover it. The [failure branch](../src/channels/turn.ts#L1530-L1543) specifically says the retry should cover the current messages. The [retry tests](../tests/settle-burst.test.ts#L103-L152) likewise require later messages to remain owed.

**Reproduction.** I exercised the failure branch, draft delivery and retry bookkeeping with a timeout while revising “Use Wednesday” after “Change it to Thursday.” The recorded sequence was retry created → Wednesday sent → retry cancelled. No retry job remained. The newer message was still eligible for separate restart recovery through its durable acknowledgement. I did not establish permanent loss.

**Why it matters.** A response that ignores an explicit correction can look more certain than the assistant has reason to be. The immediate recovery mechanism then treats that answer as sufficient.

**Recommended fix and test.** Track the message IDs covered by each draft. Keep uncovered messages queued when revision fails. Withhold an earlier draft if the newer message invalidates it. Test both a correction and an unrelated follow-up, and retain the existing no-duplicate test for a fully answered exchange.

**Source** · [turn.ts:810–865](../src/channels/turn.ts#L810-L865) · [turn.ts:1638–1669](../src/channels/turn.ts#L1638-L1669) · [retry-marker.ts:99](../src/cron/retry-marker.ts#L99) · [operator-alert.ts:278](../src/alerts/operator-alert.ts#L278)

## 6. Changed decisions can be silently rejected

**Design limitation · Deliberate protection, with a separate revision visibility gap**

**Purpose.** A background maintainer is a backstop. It should preserve the main assistant's precise wording when it has merely rediscovered the same decision. The [documentation](memory-in-view.md#what-is-settled) and [test for paraphrases](../tests/settled.test.ts#L219-L255) expressly require this. The first pass overstated that safeguard as a bug. Its documented purpose is to prevent the assistant's own wording from being overwritten.

**Where the protection falls short.** The implementation looks only at the name and status. It has no way to distinguish a paraphrase from a different decision that retains the status `decided`. It also does not record which writer supplied the earlier entry. Another guard shows a named decision once per conversation until compaction, keyed by the name alone.

**Reproduction and control.** With “venue booking” already marked `decided` for Hall A, the maintainer's write mode returned `written: false` for “Switch to Hall B.” Directly settling the same update succeeded. After the named lookup had shown Hall A, requesting the same name after the update returned no annotation. A fresh lookup instance returned Hall B. The updated entry can still arrive via ordinary prompt notes or an explicit read.

**Why it matters.** Edmund's role requires respecting changes of mind while avoiding repetitive advice. An old decision and a new decision may have exactly the same status.

**Recommended fix and test.** Keep paraphrase protection. Allow a correction explicitly linked to a previous revision and key the shown record by name plus revision. Test a harmless rewording, an explicit change with the same status, and a second lookup after a direct correction.

**Source** · [maintainer.ts:618–628](../src/persona/maintainer.ts#L618-L628) · [settled.ts:217–237](../src/persona/settled.ts#L217-L237) · [settled-beside.ts:93–115](../src/persona/settled-beside.ts#L93-L115)

## 7. Similar names and different numbers retrieve incorrect decisions

**High · Reproduced with synthetic inputs**

**Purpose.** People shorten names. A long entry such as “Orion launch planning video” should remain discoverable when someone omits “video.” The [matching tests](../tests/settled.test.ts#L348-L377) intentionally allow one missing term in a long name. The [backfill logic](../src/persona/settled-backfill.ts#L252) separately recognizes that different numbers identify different things.

**What fails.** The live matcher tolerates a conflicting identifier as readily as a missing descriptive word. A query about “Orion launch phase 3” matched a stored decision about phase 2. In a separate write test, both “Plan A” and “Plan D” reduced to the key `plan`. Saving Plan D actually replaced Plan A in the simulated file.

**Why it matters.** Edmund may confidently apply a prior decision to a different version, phase or option. The key collision can also remove an unrelated decision from the live list.

**Recommended fix and test.** Preserve meaningful variant letters in keys. Distinguish an omitted descriptor from a conflicting identifier. Check that shortened names still work, phase 3 does not retrieve phase 2, and Plans A and D coexist.

**Source** · [settled.ts:287–335](../src/persona/settled.ts#L287-L335) · [settled.ts:337–370](../src/persona/settled.ts#L337-L370)

## 8. Background memory maintenance can miss important messages

**High · Two timing cases reproduced**

**Purpose.** Delay the maintenance pass until rapid replies settle, enforce a spending limit, and skip exchanges already reviewed. The configurable minimum interval is intentional. The model should learn the final correction even when the conversation stops immediately afterward.

### A. The cooldown consumes the last pending request

The timer fires 60–120 seconds after a reply. It deletes its pending entry before checking whether the minimum interval has elapsed. If it is too early, the function returns without scheduling the remaining wait.

With a controlled clock, I completed one maintenance pass and simulated another reply four minutes later. An hour later the total was still one pass, with zero timers pending. A later reply triggered a second pass. The missed exchange may still be in the recent history at that point. The minimum interval is deliberate, and the code makes no guarantee of a final pass. I treat this as a scheduling limitation.

### B. Completion time can cover a message the maintainer never read

The maintainer captures history before the model call and stamps the time when the result is processed. A message arriving between those points can fall behind that timestamp even though it was absent from the input.

I simulated a message arriving one second after the history read and a result arriving one second later. An immediate second call returned `no new messages since last run`. This happened for both DMs and groups with both normal updates and successful rewrites. This is the stronger correctness defect because the stored progress is ahead of the data examined.

**Recommended fix and test.** Keep the cost limit. Coalesce changes into one pending pass at the earliest eligible time. Stamp the newest inbound row or timestamp actually examined. Exercise the final reply inside the cooldown and a reply arriving during the model call.

**Source** · [maintainer-observer.ts:5–67](../src/persona/maintainer-observer.ts#L5-L67) · [maintainer.ts:198–209](../src/persona/maintainer.ts#L198-L209) · [DM stamp](../src/persona/maintainer.ts#L259) · [group stamp](../src/persona/maintainer.ts#L403) · [reply trigger](../src/channels/turn.ts#L925-L936)

## 9. Personal memories can fragment across contact identities

**High · Reproduced path mismatch**

**Purpose.** The contact resolver joins verified aliases so one person can keep a continuous conversation. SMS uses its own identifiers to preserve routing and separate group membership. Those are useful distinctions.

**What fails.** Profile creation and selection use different versions of the identifier. I traced two cases through the actual path functions.

| Synthetic input | File selected during creation | File selected by another reader |
|---|---|---|
| DM from `p:+15550100023` | `p-15550100023.md` | Maintainer uses `15550100023.md` |
| SMS group with SID `CH12345` | `sms-ch12345.md` | Prompt and group tool use `ch12345.md` |

The DM prompt also accepts the raw sender handle. Two aliases can therefore share a session while selecting different profiles.

**Why it matters.** A person can teach Edmund a preference that the next reader looks for elsewhere. A group can have a file on disk that the prompt never opens.

**Recommended fix and test.** Define one profile identity for each authorized conversation and keep transport identifiers separate. Use it for creation, reading, maintenance and tools. Test equivalent handles and a round trip through an SMS group. Review existing pairs before merging any records, especially across guest or group boundaries.

**Source** · [key.ts:37–58](../src/sessions/key.ts#L37-L58) · [key.ts:109](../src/sessions/key.ts#L109) · [turn.ts:625](../src/channels/turn.ts#L625) · [turn.ts:1420](../src/channels/turn.ts#L1420) · [sms/session.ts:82](../src/sms/session.ts#L82) · [context.ts:83](../src/model/context.ts#L83) · [maintainer.ts:228](../src/persona/maintainer.ts#L228) · [person.ts:348](../src/mcp/tools/person.ts#L348)

## 10. Voice messages receive less memory and skill support

**High · Reproduced for a captionless iMessage voice note**

**Purpose.** The harness starts recall and skill selection alongside transcription to avoid adding latency. Live calls deliberately skip automatic recall for responsiveness. This finding concerns recorded messages where the transcript is already available.

**What fails.** The watcher stores the transcript separately from ordinary message text. The attachment renderer uses it, but three lookup paths construct the query solely from message text. An already available transcript faces the same omission as one that has yet to finish.

I passed “What did we decide about the venue booking?” through the lookup branches as typed text and as a voice attachment with a preloaded transcript.

| Harness behavior | Typed message | Voice note alone |
|---|---|---|
| Semantic recall request | Sent with question | No request |
| Skill suggestion input | Question | Empty string |
| Named decision lookup | Called | Skipped |
| Speech in attachment section | Inapplicable | Present |

The background maintainer separately reads decoded message text from history. That path does not add the attachment transcript. The model can still understand the voice note, consult tools, or capture information itself.

**Why it matters.** Edmund can understand what someone asked yet miss the earlier decision that would make the answer useful.

**Recommended fix and test.** Use available speech alongside the caption for eligible recorded messages. Keep the existing text fast path and live-call, guest and group restrictions. Test the same question as text, an already transcribed attachment, and an attachment transcribed during the turn.

**Source** · [watcher.ts:411–440](../src/imessage/watcher.ts#L411-L440) · [turn.ts:190–199](../src/channels/turn.ts#L190-L199) · [turn.ts:1071–1099](../src/channels/turn.ts#L1071-L1099) · [turn.ts:1234–1243](../src/channels/turn.ts#L1234-L1243) · [envelope.ts:235–243](../src/channels/envelope.ts#L235-L243) · [history.ts:118–132](../src/imessage/history.ts#L118-L132) · [maintainer.ts:510–519](../src/persona/maintainer.ts#L510-L519)

## 11. Messages arriving mid-turn lose conversational context

**High · Reproduced for threaded replies in an active Claude turn**

**Purpose.** [Mid-turn delivery](../src/claude/mid-turn.ts#L1-L23) lets someone redirect a long task at the next tool step. Once the running conversation has received a message, removing the queued copy prevents a duplicate answer.

**What fails.** The normal path resolves the message being replied to, including its author, text and attachments. The mid-turn note includes the arriving message's own ID but omits its parent. This matters for a short reply like “Use this one instead.”

**Reproduction and control.** I changed only the parent ID of a synthetic threaded message. Both mid-turn notes were identical. The normal path resolved the specified parent and the pending queue preserved it. After simulating the worker's echo, the queue split left zero messages for another pass.

**Why it matters.** The parent can contain the only evidence identifying the right proposal or image. An echo confirms receipt, so the existing duplicate-prevention logic is behaving as designed. The defect is dropping the reference before relying on that receipt. This test cannot establish whether a particular model understood the request from surrounding context.

**Recommended fix and test.** Include a bounded quotation and parent ID when possible. If the reference needs an attachment that the running turn cannot receive, defer that message to the full path. Test two otherwise identical replies targeting different parents, with one final response per incoming message.

**Source** · [mid-turn.ts:57–85](../src/claude/mid-turn.ts#L57-L85) · [history.ts:63–87](../src/channels/history.ts#L63-L87) · [session-queue.ts:72–102](../src/channels/session-queue.ts#L72-L102) · [turn.ts:961–974](../src/channels/turn.ts#L961-L974) · [mid-turn-queue.test.ts:66](../tests/mid-turn-queue.test.ts#L66)

## 12. Cross-channel recall excludes unseen messages

**Medium · Reproduced with a controlled search result**

**Purpose.** Avoid retrieving the recent messages already visible to Edmund. The visibility cutoff was introduced to recover older messages after compaction (`b6d8a89`, #80). Cross-channel retrieval later added the same person's other conversation (`2b99dd9`, #105) so an answer could use what they said on either line.

**What fails.** The current conversation supplies one time boundary. The search includes related chat IDs, then applies that same boundary to every candidate. An SMS written an hour ago is still absent from a two-hour iMessage history block.

**Reproduction and control.** I used the related-chat resolver and automatic recall with a simulated store applying the real row filter. The sole candidate was an hour-old SMS with a perfect score. The two-hour iMessage cutoff returned zero hits. Moving the cutoff to the present returned one. This isolates the time filter from embedding quality. It does not establish the frequency of missed matches in live conversations.

**Why it matters.** Someone who switches lines can reasonably expect the assistant to remember the change of plan they sent on the other line. The feature designed to provide that continuity loses precisely the recent change.

**Recommended fix and test.** Apply the current history cutoff only to message rows from the chat actually represented in the prompt, or track visibility per chat. Keep the existing contact and group boundaries. Test both directions with a recent visible message and a recent unseen message of equal relevance.

**Source** · [session-scope.ts:52–80](../src/sessions/session-scope.ts#L52-L80) · [wire-recall.ts:321–351](../src/boot/wire-recall.ts#L321-L351) · [auto-recall.ts:309–323](../src/memory/auto-recall.ts#L309-L323) · [vector-store.ts:1347–1369](../src/memory/vector-store.ts#L1347-L1369)

## 13. Isolated scheduled tasks interfere with conversation memory

**Medium · Conditional on jobs configured with fresh context**

**Purpose.** A self-contained scheduled job runs in its own model thread to avoid loading or changing the main conversation. It keeps the parent conversation's identity so it can use the correct permissions, workspace and delivery destination. The [fresh-job tests](../tests/cron-fresh-context.test.ts#L116-L177) expect the next normal turn to learn what the isolated job sent.

### A. Visibility is shared between model threads

The scheduler passes the same session key while requesting a separate model session. Skill reads and the record of named decisions previously shown use that shared key. The isolation applies to the model thread, but those records do not distinguish threads.

I replayed the visibility functions with a shared conversation key. After a tool result in the first context received a decision, the next message naming it returned no decision annotation. A separate lookup instance returned the decision. A skill read against the same key after the last restart was classified as `current`, a state that suppresses a suggestion. The shared lookup behavior was reproduced in memory. The connection to a fresh job was traced in the scheduler and worker setup. I did not observe a live job withholding a particular suggestion.

### B. SMS sends have no matching handoff source

Delivery routes an `sms:` chat ID to the SMS transport. The fresh-job handoff reads sends from Apple’s `chat.db` using that ID. The [SMS identity contract](../src/sms/session.ts#L76-L85) deliberately creates IDs that cannot match an Apple chat. The handoff stores nothing if the send list is empty. Ordinary SMS transcript history can still provide the text when that history is included.

**Why it matters.** The next assistant turn may lack a playbook, prior decision or sent message that the harness thinks is already accounted for. A reply like “yes, go ahead” can then be hard to interpret.

**Intent check.** The [1,500-byte handoff budget](../src/cron/fresh-notes.ts#L12-L48) and [one-time consumption](../tests/cron-fresh-context.test.ts#L182-L198) are explicitly tested. I removed them from the bug count. A failure after the handoff has been taken remains a reliability tradeoff.

**Recommended fix and test.** Keep permissions and routing tied to the conversation. Scope visibility records to the model thread that received the content. Build the handoff from confirmed sends for the relevant transport. Test a fresh job that reads a skill, sees a decision and sends a message, followed by an ordinary turn on each supported line.

**Source** · [scheduler/fire.ts:440–460](../src/scheduler/fire.ts#L440-L460) · [claude/runner.ts:590–607](../src/claude/runner.ts#L590-L607) · [main.ts:547–573](../src/main.ts#L547-L573) · [main.ts:772](../src/main.ts#L772) · [skills.ts:209](../src/mcp/tools/skills.ts#L209) · [standing.ts:31–50](../src/skills/standing.ts#L31-L50) · [suggest.ts:130–137](../src/skills/suggest.ts#L130-L137) · [deliver.ts:263–284](../src/channels/deliver.ts#L263-L284) · [scheduler/fire.ts:306–325](../src/scheduler/fire.ts#L306-L325) · [reception.ts:30–54](../src/scheduler/reception.ts#L30-L54) · [cron/store.ts:189–193](../src/cron/store.ts#L189-L193)

## 14. Full memory rewrites can silently discard deadlines

**Medium · Reproduced in both DMs and groups**

**Purpose.** A full rewrite lets the maintainer clean up a stale profile in one operation. Separately, a dated commitment should schedule a drafting turn so Edmund can prepare something usable before it is due. Skipping duplicate note appends after a rewrite is sensible. A scheduled action is a separate output.

**What fails.** The parser accepts both `full_rewrite` and `deadlines` in one result. Once a rewrite succeeds, both maintenance paths record success and return before reaching deadline scheduling. The existing [deadline wiring test](../tests/deadlines.test.ts#L89-L96) counts two call sites in source. It does not exercise either early return.

**Reproduction and control.** I supplied the same future proposal deadline with and without a full rewrite. The simulated store started with no existing jobs. The model response, clock and external writes were controlled. The actual maintenance control flow and deadline scheduler ran.

| Maintenance result | DM jobs created | Group jobs created | Reported success |
|---|---:|---:|---|
| Normal update with deadline | 1 | 1 | Yes |
| Accepted full rewrite with the same deadline | 0 | 0 | Yes |

**Why it matters.** The commitment can remain legible in the notes while the work Edmund was supposed to initiate never gets scheduled. How often a live maintainer returns this combination is unknown.

**Recommended fix and test.** Handle deadlines after either successful write strategy and before declaring the exchange fully processed. Keep duplicate detection and dry-run behavior. Exercise successful rewrites, failed rewrites, ordinary updates and repeated deadlines in both conversation types.

**Source** · [maintainer schema](../src/persona/maintainer.ts#L106-L114) · [DM path](../src/persona/maintainer.ts#L248-L292) · [group path](../src/persona/maintainer.ts#L390-L436) · [parser](../src/persona/maintainer.ts#L591-L610) · [deadline scheduler](../src/persona/maintainer.ts#L669-L759)

## 15. Codex can lose recent conversation history after a persona edit

**High when triggered · Conditional backend reproduction**

**Purpose.** Avoid repeating recent messages on a normal resume. When the shared persona changes, start a new thread so the revised instructions apply. The inbound pipeline already handles a provider switch before constructing history.

**What fails.** The history builder sees a stored model session and omits recent DM history when `history_always` is false. The Codex runner then detects a shared persona fingerprint change, drops the session ID and starts without the old thread. The already-built message does not regain recent history. A routine edit to a person's profile does not itself change the shared fingerprint.

**Reproduction and control.** I ran the history builder and the Codex runner up to a simulated process launch with the incoming message “Yes.” The previous thread existed in the first two cases. The third began without a stored thread.

| Case | Thread passed for resume | Recent text supplied with “Yes” |
|---|---|---|
| Normal resume | Existing ID | No, as intended |
| Shared persona fingerprint changed | None | No |
| Cold start known before history selection | None | Yes |

**Why it matters.** A short confirmation can arrive without the earlier offer that gives it meaning. Other prompt material and recall can still help. I found no evidence that a specific live Codex answer was affected.

**Recommended fix and test.** Decide whether the thread will resume before building the envelope. Share that decision with the runner. Test the three cases above and preserve the intentional history omission for successful resumes.

**Source** · [turn.ts:534–553](../src/channels/turn.ts#L534-L553) · [turn.ts:981](../src/channels/turn.ts#L981) · [history.ts:185–202](../src/channels/history.ts#L185-L202) · [persona.ts:55–79](../src/model/persona.ts#L55-L79) · [codex/runner.ts:300–318](../src/codex/runner.ts#L300-L318) · [codex/runner.ts:416](../src/codex/runner.ts#L416)

## 16. Some Codex processes inherit the wrong context window

**Medium · Conditional on using Codex for auxiliary work**

**Purpose.** The [backend isolation tests](../tests/codex-config-isolation.test.ts#L32-L42) require the main Codex runner to use its own context-window setting. An unset Codex override lets the CLI use its model metadata.

**What fails.** The daemon and tool environment still export the Claude setting as `EDMUND_CONTEXT_WINDOW_TOKENS`. The one-shot and detached-agent paths read this value when constructing Codex arguments. The main runner correctly reads the Codex setting instead.

**Reproduction.** With a simulated environment containing a Claude window of 250,000 and no Codex override, both auxiliary argument builders emitted `model_context_window=250000`. This verifies the override. I did not run a live CLI, measure a model's actual window, or establish that any request exceeded it.

**Why it matters.** Background research or analysis may operate with a smaller or larger allowance than the selected model's configured limit. The direction of the error depends on the model.

**Recommended fix and test.** Resolve the context window by backend for every launch path. With only a Claude override, all Codex paths should omit the setting. With an explicit Codex override, they should agree on its value.

**Source** · [main.ts:228–232](../src/main.ts#L228-L232) · [mcp-config.ts:395–397](../src/model/mcp-config.ts#L395-L397) · [one-shot.ts:133](../src/model/one-shot.ts#L133) · [agent-runner.ts:178](../scripts/agent-runner.ts#L178) · [codex/runner.ts:155–157](../src/codex/runner.ts#L155-L157) · [main runner](../src/codex/runner.ts#L382-L386)

## 17. A memory tool can report the wrong prompt coverage

**Medium · New in the second pass · Reproduced and measured**

**Purpose.** The [memory receipt design](memory-in-view.md#receipts) gives Edmund a way to judge whether a saved fact will be in front of him. If a fact falls outside the prompt, Edmund may need to look it up explicitly.

**What fails.** The receipt computes visibility by rendering a copy with an empty read hint. The actual prompt allocates space for a 75-byte personal or 90-byte group instruction explaining how to read the full file. Near the budget boundary that changes which entries fit. The receipt also predicts a fresh render from the current file, so it cannot establish what a currently frozen prompt contains.

**Reproduction.** In a 14,047-byte synthetic profile with one “What I've Learned” entry, the receipt said that the only entry, “Always use CSV,” was in view. Rendering the same body at 12,288 bytes with the prompt's actual hint omitted it. The two renders used the same source content and budget. No frozen snapshot was needed to cause this discrepancy.

**Why it matters.** Accurate feedback helps Edmund recognize a gap in his own context. A false assurance can lead him to rely on a preference he will have to retrieve again.

**Recommended fix and test.** Use the same render inputs for the prompt, tool receipt and coverage report. Label a prediction of the next render separately from current visibility. Compare the helper and renderer on both sides of the byte boundary for personal and group files.

**Source** · [in-view.ts:28–49](../src/persona/in-view.ts#L28-L49) · [noteReceipt](../src/persona/in-view.ts#L99-L115) · [person.ts:157–182](../src/mcp/tools/person.ts#L157-L182) · [subject.ts:50–62](../src/model/subject.ts#L50-L62) · [system-prompt hints](../src/model/system-prompt.ts#L97-L100) · [receipt tests](../tests/settled-in-view.test.ts#L360-L386)

## What changed after checking intent

The second review separated directly reproducible defects from the cost of a deliberate policy. These distinctions affect which changes are worth making.

| Original concern | Conclusion after checking intent |
|---|---|
| Supplemental notes are clipped and not automatically repeated | [Explicitly tested](../tests/subject-freeze.test.ts#L132-L146). The defect in finding 1 is the empty profile entering this path. |
| Archived material stays in a cached prompt | Correct for observations moved to save space. The [archive test](../tests/subject-freeze.test.ts#L109-L130) does not exercise superseded material. |
| A maintainer cannot replace an existing same-status decision | Deliberate. Finding 6 documents its limits and separately demonstrates suppression of a newly written revision. |
| Long names match even with one missing word | Deliberate. Finding 7 isolates a conflicting identifier and a separate storage-key collision. |
| The maintenance interval reduces model calls | Deliberate. Finding 8 distinguishes the missing final pass from a progress timestamp that covers an unread message. |
| A seen mid-turn message leaves the queue | Deliberate. Finding 11 demonstrates the parent reference missing from the model's input. |
| Fresh-job handoffs are bounded and consumed once | Deliberate. Finding 13 focuses on thread-specific visibility and the missing SMS data source. |
| Recall can mark results seen before a failed turn actually receives them | [Already documented](../src/boot/wire-recall.ts#L269-L280). Excluded as a new finding. |

I excluded a speculative duplicate-reply claim for disabled coalescing. The missing parent in finding 11 was independently reproducible.

## Repair order

Edmund's most important capability is continuity. A person should be able to correct a detail, switch channels, return later with a short reply, and expect the assistant to act on the latest applicable information. A larger context window alone cannot restore an empty profile, retract invalid evidence or reopen a cancelled retry.

| Priority | Work | Acceptance check |
|---|---|---|
| P0 | Preserve the profile across scheduled and proactive runs (#1). | In a non-guest DM with a populated profile, the first normal turn after each wake-up retains the same applicable operating principles. An explicit deletion still clears the profile. |
| P0 | Separate retractions from ordinary archiving (#2, #3). | A cancelled task disappears from the next prompt and cannot return as positive consolidation evidence. A still-valid archived observation remains usable. |
| P0 | Preserve follow-up corrections through delivery failures (#5). | A failed revision leaves the new message owed. A fully delivered answer still suppresses duplicates. |
| P1 | Make recall and receipts reflect actual prompt coverage (#4, #17). | An omitted fact is eligible for retrieval in its authorized chat. The helper and prompt agree at budget boundaries. |
| P1 | Protect decision identities and revisions (#6, #7). | Different plans coexist. An explicit revision is visible once, while a paraphrase causes no duplicate. |
| P1 | Close maintenance timing and deadline gaps (#8, #14). | No unread message is marked reviewed. A successful rewrite and an ordinary update schedule the same valid commitment exactly once. |
| P1 | Preserve identity and conversational references (#9–#12). | Equivalent handles agree. A recorded question, a threaded reply and a recent cross-line correction retain the information needed to interpret them. |
| P2 | Separate fresh-job visibility from the main thread (#13). | The conversation learns what was sent while retaining access to notes and skills only the isolated job read. |
| Before enabling affected Codex paths | Align thread resets and model configuration (#15, #16). | A new thread receives history when configured. All launch paths honor the same provider-specific window. |

## Evidence and limits

- **Controlled checks.** I ran selected TypeScript functions and extracted branches in memory. External effects such as model launches, file writes, timers, database access, message delivery and job creation were simulated as needed. The full integration suite was not run. No live model was asked to answer a test question.
- **History and scope.** I checked relevant tests, design notes and repository history, especially `e9703fb` (#107), `1edaa88` (#111), `2b99dd9` (#105), `b6d8a89` (#80), and `271792c` (#69). This cannot establish that no one has previously noticed an issue. The checkout contained concurrent changes, particularly around Codex. Source links refer to the reviewed working tree and line numbers may move.
- **Impact.** The audit demonstrates missing or contradictory inputs and specific failure paths. It does not quantify the percentage of wrong replies, a change in model intelligence or the improvement any proposed repair would deliver. A useful follow-up evaluation would replay matched conversations before and after fixes, checking correct decisions, corrections honored, follow-through, duplicate messages, latency and context cost together.
- **Changes.** The only artifact created for this review was this report. No harness source, settings, persona files, saved prompts, scheduled jobs, databases or running services were changed by the review.
