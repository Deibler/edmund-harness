# Edmund harness audit fixes

December 18, 2026 · Based on `fc65334` · [Original audit](intelligence-degradation-audit-2026-12-18.md)

The original audit described the working tree based on `ee6d8fe`. The intervening changes added separate provider threads and Codex mid-turn delivery. The fixes use the current thread selection and reply queue. They leave the original audit as a historical record.

## What changed

| Audit item | Behavior after the fix | Regression coverage |
| --- | --- | --- |
| 1. Scheduled and proactive turns | A DM’s session determines whose profile to read even when an event has no sender. An empty snapshot refreshes when the profile exists. Guest restrictions still apply. | [Profiles](../tests/profile-visibility.test.ts), [snapshots](../tests/subject-freeze.test.ts) |
| 2. Corrections in frozen prompts | A missing line can stay frozen only when the archive identifies a move for space. Explicit retraction wins even if the same line moved earlier. | [Snapshots](../tests/subject-freeze.test.ts) |
| 3. Consolidation | Archived evidence excludes superseded entries and rewrite drops. The reader still accepts old observations from before archive headings were introduced. | [Memory gates](../tests/persona-memory-gates.test.ts), [archive cases](../tests/subject-freeze.test.ts) |
| 4. Automatic recall | Recall previews the bound profile and the notes that fit in the envelope. Only omitted lines of a matching, current profile chunk can surface. Visibility checks happen before ranking. A changed chunk can be shown again. | [Recall](../tests/auto-recall.test.ts), [snapshots](../tests/subject-freeze.test.ts) |
| 5. Failed follow-ups | The harness withholds an obsolete draft. A transient revision failure gets one immediate retry with the unanswered messages, attachments and a reminder to check completed actions. Operator-actionable errors use the delayed retry. Non-retryable failures retain the durable inbound records. | [Full turn simulation](../tests/failed-revision.test.ts), [retry bookkeeping](../tests/settle-burst.test.ts) |
| 6. Changed decisions | The maintainer can correct a decision with the same status by quoting the exact earlier revision. A stale target is rejected. Paraphrases without a correction still leave the earlier wording intact. Revised entries can be shown again. | [Decisions](../tests/settled.test.ts), [visibility](../tests/settled-in-view.test.ts) |
| 7. Similar names | A short description may still match a longer name. Meaningful numbers and variant letters must match. Plan A and Plan D can coexist. | [Matching](../tests/settled.test.ts) |
| 8. Missed maintenance | Each conversation retains a pending pass through its cooldown. The cursor advances only through inbound messages available to that pass. | [Maintenance](../tests/maintenance-continuity.test.ts) |
| 9. Profile identity | Creation, reading, maintenance, compaction and tools use the conversation’s profile identity. SMS transport routing still uses the number or group SID. When both filenames exist, the older bare-SID file takes precedence if it has notes. An empty older scaffold gives way to the prefixed file. | [Profiles](../tests/profile-visibility.test.ts), [maintenance](../tests/maintenance-continuity.test.ts) |
| 10. Recorded speech | Eligible lookups use captions and available transcripts, including speech transcribed during the turn. The group addressing check runs before the lookup. Guest and live-call exclusions remain. Deferred maintenance can use the transcript. | [Voice inputs](../tests/mid-turn-queue.test.ts), [media](../tests/local-media.test.ts), [history](../tests/maintenance-continuity.test.ts) |
| 11. Threaded replies | Mid-turn delivery includes a bounded quote and the parent message ID. A parent that cannot be resolved in the chat, or needs an attachment, waits for the full envelope. | [Mid-turn queue](../tests/mid-turn-queue.test.ts) |
| 12. Cross-channel recall | The recent-history cutoff applies to messages on the line shown in the prompt. Related chats remain subject to existing contact and group boundaries. | [Both directions](../tests/auto-recall.test.ts) |
| 13. Fresh jobs | Skill visibility and decision annotations are separate for each isolated run. Routing and permissions stay with the conversation. The handoff reads outbound messages from the matching transport during the run and retains the existing one-time budget. | [Scheduled jobs](../tests/cron-fresh-context.test.ts), [skills](../tests/profile-visibility.test.ts), [decisions](../tests/settled-in-view.test.ts) |
| 14. Deadlines | Successful full rewrites and ordinary updates process deadlines before stamping the pass. Failed rewrites and dry runs schedule nothing. Duplicate protection stays in place. | [Write paths](../tests/persona-memory-gates.test.ts), [deadlines](../tests/deadlines.test.ts) |
| 15. Codex history | A persona edit that requires a new Codex thread requests recent history before the envelope is built. This also covers returning to a parked thread. Successful resumes retain the history saving. | [Provider threads](../tests/thread-park.test.ts) |
| 16. Context windows | The main Codex runner, detached agents and one-shot calls use the Codex override. A Claude-only override leaves the Codex limit unset. | [Tool environment](../tests/codex-tool-env.test.ts) |
| 17. Memory receipts | The tool and coverage report use the renderer’s actual personal or group hint and byte budget. Receipts describe the next rebuild and allow for a frozen current prompt. | [Boundary checks](../tests/profile-visibility.test.ts), [receipts](../tests/settled-in-view.test.ts) |

## Follow-up regression review

- **Retries.** The first version could rerun a rejected request immediately and miss a timeout thrown by the runner. The recovery path now applies the runner’s retry rules to returned and thrown transient failures. An additional message arriving during the failure survives in order. The guest rate counter skips the already counted original batch. The [turn simulations](../tests/failed-revision.test.ts) also cover a second failure and preserving the original draft when the model explicitly elects to do so.
- **Decision names.** The matcher interpreted “plan a trip” as Plan A and a possessive as variant S. It could also collapse two numbered labels when their numbers were swapped. The [matcher](../src/persona/settled.ts) binds identifiers to the words they qualify before removing duplicate terms. [Tests](../tests/settled.test.ts) cover repeated labels and reordered names.
- **Memory visibility.** A lookup previously counted as shown before the model succeeded. A retry could miss the result, and a cold thread could inherit the previous thread’s exclusions. [Recall](../src/boot/wire-recall.ts) now records visibility after success and checks the thread and compaction boundary. A withdrawn and reinstated addition can [appear again](../tests/subject-freeze.test.ts).
- **Group profiles.** An empty older scaffold could conceal a populated SMS file. Older group index entries can also carry the bare SID. [Automatic recall](../tests/auto-recall.test.ts) accepts that SID only for the same group’s verified live chunk. This exception does not extend to messages or other groups. If both profile files contain notes, the older file is used and the other is left untouched.
- **Replies.** The [two reply paths](../tests/mid-turn-queue.test.ts) now check the same conversation when resolving a parent. When coalescing is off, a new message waits for its own turn, avoiding a second request to answer it during the current one.

## Verification

The full suite with the example configuration passed with 5,255 tests and 21 skips. The [prompt budget checks](../tests/prompt-budget.test.ts) retain their original limits. Shorter workspace, tool and file delivery instructions and a shorter operating rules pointer save 1,803 bytes in both prompt fixtures.

The workspace example also used `path` where `send_attachment` requires `file_path`. The [schema check](../tests/prompt-tool-signatures.test.ts) now reads examples with escaped backticks in template literals. It failed on the previous example and passed after the correction.

The [shared prompt version](../src/model/persona.ts) changed so Codex picks up the new instructions on its next turn after deployment. A Codex thread with the previous fingerprint starts a new thread with recent history. Claude can resume and picks up the text when its worker is recycled.

### Operating limits

- An isolated profile exercise covered scheduled and proactive events between normal messages, aliases, guest exclusion, preview without consuming a new note, and writes and reads for both SMS group filename conventions.
- With the SMS channel and people maintainer enabled, deferred maintenance now reads the SMS transcript. Generated speech is cached in memory for up to 256 messages, with an 8,000-character limit per message. A restart clears that cache. Available Apple transcripts can still be read from Messages.
- No existing profiles were merged or rewritten. No live messages, model calls, scheduled tasks or daemon restarts were used to validate the fixes. The changes take effect when the updated harness is run.
