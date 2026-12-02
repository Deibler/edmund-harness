# SMS channel (Twilio) — design + activation runbook

Built 2026-08-30. Code is fully wired and tested; the channel is INERT until
`[sms].enabled = true` — no port binds, no deliverer registers, no money.

## What it is

Edmund's second identity: a real phone number, +1 (555) 010-0000, for people
without iMessage — including green-bubble group texts. Routing is decided by
the room, so nothing existing changes:

| room                        | Edmund's address        | path            |
|-----------------------------|-------------------------|-----------------|
| DM over iMessage            | bot@example.com | chat.db (as today) |
| group, all iMessage         | bot@example.com | chat.db (as today) |
| DM over SMS                 | (555) 010-0000          | Twilio Messages |
| group with any SMS member   | (555) 010-0000          | Twilio Conversations (group MMS) |

A message physically arrives on exactly one transport; the arrival path IS
the router. To keep an all-iMessage group blue, people must add Edmund by his
EMAIL — adding the phone number makes any group green by SMS's nature.

## Architecture (mirror pattern, second use)

- `src/sms/session.ts`   — `sms:dm:<handle>` / `sms:group:<CHsid>` namespaces
- `src/sms/segment.ts`   — GSM-7/UCS-2 cost model + URL-safe chunking
- `src/sms/media.ts`     — inbound photos: REST lookup (SDK) + MCS download
- `src/sms/signature.ts` — X-Twilio-Signature validation (fail closed)
- `src/sms/store.ts`     — transcript (chat.db knows nothing), consent,
                           group rosters, webhook idempotency; in state.db
- `src/sms/client.ts`    — Messages + Conversations REST, typed errors
- `src/sms/channel.ts`   — admission gate, keywords, deliverer, enqueue
- `src/sms/server.ts`    — loopback webhook listener (:4790)
- `src/sms/twilio-config.ts` — idempotent Twilio webhook config (applies
                           public_base_url at boot; would also self-heal a
                           rotating quick tunnel if the named one ever went)
- Seams: `deliverReply` sms branch; `Deps.sms` history/roster providers;
  `isGroupSession`/`chatIdFromKey` know sms keys; envelope `[SMS · …]`
  header + channel-reality note; typing suppressed.
- **Anything that reads a conversation must branch on `sms:`.** chat.db has
  no rows for a Twilio conversation, so a chat.db read "succeeds" with zero
  rows and the room looks empty. The envelope, cold wake-ups
  (`wakeThread`: roster + thread), the history MCP tools
  (`src/mcp/tools/sms-history.ts`) and the ghost (`GhostDeps.sms`) all read
  the SMS store. A new history reader needs the same branch and a test with
  a chat.db that throws when touched.

## Safety posture

- **Admission** (`src/sms/admission.ts`): with an empty allowlist, a number
  may text the line when the contact book can name it, when the assistant
  texted it first, when it is in a group text on this line with a named
  contact, or when the operator let it in (`sms_admit`).
  `allow_unknown_senders = true` answers everyone. (SMS sessions live
  OUTSIDE the guest-tier machinery — this gate is the door.)
- **A refused text is held, never dropped** (`src/sms/held.ts`). It is kept
  in `sms_held` for 30 days, and once the sender has been quiet for 90
  seconds the operator's own conversation is woken with who texted and what
  they said. `sms_admit(handle)` there lets the number in and hands the held
  texts, with their photos, to the conversation with that number to answer.
  Nothing is sent to a number that has not been let in.
- **Consent**: STOP/START tracked locally per person and enforced in OUR
  send path (Twilio's Advanced Opt-Out is their copy, not a guard on ours).
  A 21610 send error records the opt-out. Group "Stop" is conversation, not
  a carrier opt-out.
- **Webhooks**: signature-validated against the CURRENT tunnel URL; no
  token or URL ⇒ every request rejected. Retries dedup on MessageSid.
- **Cost**: a DM reply is SMS, normalized to GSM-7 and chunked to ≤3
  segments × ≤3 parts. A group reply is MMS, billed flat per recipient
  whatever its length (measured 2026-11-03: $0.022 + ~$0.008 carrier fee per
  recipient, 212 of 212 sends from 0 to 456 chars), so it goes as ONE message
  and splits only at Twilio's 1,600-char Conversations limit. Every extra part
  is another full charge to every member.
- **Inbound media**: Twilio delivers each photo as its own Conversations
  message with an EMPTY body (text + photo = two messages in the same
  second). The webhook's `Media` field has no documented shape, so an empty
  body (or a non-empty `Media` hint) triggers a REST lookup of the message's
  `media` array, then MCS: authenticated `GET mcs.us1…/Services/{IS}/Media/{ME}`
  → `links.content_direct_temporary`, fetched at once without auth (it
  expires in 300 s). Files stage in `data/sms-media/` (pruned after 14 days)
  and reach the turn as ordinary attachments. A failed download is named to
  the model so it can ask for a resend; it is never dropped. Before this,
  the handler read `NumMedia` (a Programmable Messaging parameter the
  Conversations webhook never sends) and every photo was lost: 9 of 9.
- **Outbound media**: `send_attachment` in an SMS session uploads the file
  to the conversation's MCS (`POST mcs.us1…/Services/{IS}/Media`, raw bytes,
  API key auth, 201 → `{sid: "ME…"}`) and posts a Conversations message with
  that `MediaSid` (SDK) within Twilio's 5-minute attach window. DMs go
  through the person's own Conversation too, so no file ever needs a public
  URL; a DM with someone who has never texted the number is refused in
  words. MMS prep: HEIC/HEIF/WebP/TIFF/BMP → JPEG, images shrunk and video
  transcoded under 4.5 MB (Twilio's MMS ceiling is 5 MB), and types MMS
  can't carry (Office docs, zips, HTML) are refused with "shelve it and text
  the link". One file per message, billed as one MMS per recipient.
- **Group history**: same active-thread view as an iMessage group (30-minute
  breaks, 30-line cap). Recall indexes chat.db only, so a cold start is told
  earlier threads exist and to read back with `get_thread_context`.
  beyond that truncated rather than flooding. Full URLs only (shorteners
  are carrier-filtered).

## Activation (when the A2P campaign is APPROVED)

1. `.env` — replace with the clean shape (all four):
   `TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`
   `TWILIO_API_KEY_SID=SK…` `TWILIO_API_KEY_SECRET=…`
   `TWILIO_AUTH_TOKEN=…` ← the REAL auth token (Console → Account → API
   keys & tokens). Without it every inbound webhook is rejected (by design).
2. Tunnel: ALREADY STANDING (done 2026-08-31). Named tunnel `edmund-sms`
   (<tunnel-uuid>) runs under
   com.edmund-harness.sms-tunnel; https://sms.example.com maps to
   127.0.0.1:4790, verified end-to-end (200 with a listener, 502 without,
   catch-all 404). Token: data/secrets/sms-tunnel-token (600). Expect 502 until the
   daemon starts its listener; 530/1033 would mean the tunnel itself is down.
3. `config.toml` → `[sms] enabled = true`.
4. Restart the daemon. Boot log should show `[sms] webhook listener on
   127.0.0.1:4790` and, within a minute, `twilio webhooks pointed at tunnel`.
5. Prove the round trip from a real non-iPhone: text the number, watch the
   reply, and verify the transcript rows in state.db (`sms_messages`).
   Sample size one proves plumbing, not the channel — keep watching.

## One assistant, two lines

A conversation on the text-message line is a session of its own, as one on
iMessage is. What joins them:

- **Messages.** `message_contact` goes either way and from a group chat on
  either line (`src/relay/relay.ts`, `relayOrigin` in
  `src/mcp/tools/contacts.ts`). With no line named, a person is reached on the
  line they last wrote on: chat.db has a row for anyone iMessage was ever
  tried with, so "has iMessage history" does not mean iMessage reaches them.
  The receiving conversation is told the exact call that answers, with the
  line and, for a group, the room.
- **Context.** The transcript is indexed for recall beside chat.db's messages
  (`Indexer.attachSms`), under the chat guid the turn runs in
  (`sms:<handle or Conversation SID>`). A DM's recall also covers the same
  person's conversation on the other line (`relatedChatGuids`); a group's
  covers the group alone. Person files are keyed by handle and were always
  shared.
- **Proactive messages.** A reply by text is what scores one as engaged
  (`src/ghost/outcomes.ts`); chat.db never sees it.
- **The dashboard.** Every page names a conversation through
  `dashboard/server/services/labels.ts`, which knows both lines: an SMS
  conversation carries "· SMS" so the same person's two are told apart.
  Session history and "send as assistant" read and write the line the session
  is on. The Contacts page lists everyone on either line with no saved name.

- **What the assistant brings up itself.** A capability announcement is
  never a message of its own: it is a note added to a reply the person asked
  for (`src/announce/offer.ts`), so on this line it costs nothing a reply
  would not. Who hears one is decided by how often they write, counted
  across both lines as one person (`SmsEngagement`), and someone told on one
  line is not told again on the other. A recurring-interest page is a
  message the assistant starts; the ideator reads a one-to-one SMS
  conversation from the line's own transcript (`src/ideation/sms-source.ts`)
  and sends the link there. That one is an unprompted text from a 10DLC
  number, which carriers filter when there are many: the pacing in
  `src/ideation/pacing.ts` is what keeps it few.

## Reading the line: the Texts page and app

iMessage has Messages.app on the Mac. The SMS line has the dashboard's
`/texts` page (`dashboard/web/src/pages/TextsPage.tsx`, API in
`dashboard/server/routes/sms.ts`): conversations on the left, the open one on
the right, attachments inline, a field to type in. It is the assistant's side
of the line, so its own messages are the green ones.

- A text typed there goes out through the same sender as everything else and
  is recorded as the assistant's, so the conversation's history has it.
- It can only be typed into a conversation the line already has. A held
  number is listed apart, with a "Let in" button that runs what `sms_admit`
  runs.
- Attachments are fetched from Twilio on demand and kept in `data/sms-media`.
  Only pictures, audio and video are shown in the page; anything else a
  stranger could send is offered as a download.

`native/texts-app/build.sh` builds a small Mac app that is this page in a
window of its own, and prints its path. Put the path in
`[dashboard].texts_app` and the dashboard opens it, in the background,
whenever the harness starts.

## Known limitations (deliberate)

- No delivery-receipt persistence yet (failures are logged from /sms/status).
- Same person on iMessage AND SMS = two separate sessions by design. They
  hand things to each other with `message_contact`: `list_contacts` shows
  group texts on this line (ids that start `sms:CH`) and marks people who
  are reached on it, and a relay into either is answered over SMS by the
  session there (`src/relay/relay.ts`). A number that has never been on the
  line is not cold-texted: the operator opens the line to it first.
- Sole-prop campaign: ≤1 msg/sec, one number, T-Mobile daily caps.
