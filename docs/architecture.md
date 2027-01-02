# Architecture

This page explains what runs, in what order, and how one message becomes one
reply. It is written from the code as of September 2026. Where the code and
this page disagree, the code is right; please open an issue.

## The processes

Four kinds of process are involved, and only one of them is yours to start.

```mermaid
flowchart LR
    subgraph mac[Your Mac]
        MSG[Messages.app<br/>with imcore-bridge injected]
        DB[(chat.db)]
        D[edmund daemon<br/>bun src/main.ts]
        W1[claude or codex worker<br/>one per active session]
        MCP[MCP tool server<br/>bun src/mcp/server.ts<br/>one per worker]
        DASH[dashboard server<br/>separate process]
    end
    MSG <-->|Unix socket| D
    MSG --> DB
    DB -->|read only| D
    D -->|stdin/stdout JSON| W1
    W1 -->|stdio JSON-RPC| MCP
    MCP -->|control socket| D
    DASH -->|kick files, shared SQLite| D
```

- **The daemon** (`src/main.ts`) watches `chat.db`, runs the turn pipeline,
  owns every SQLite file under `data/`, and holds the only connection to the
  bridge inside Messages.app.
- **Messages.app** does the actual sending. The `imcore-bridge` dylib is
  injected into it and exposes IMCore operations over a Unix socket. If the
  injected side goes silent, the daemon's supervisor relaunches Messages.
- **Workers** are `claude` or `codex` CLI processes. With the warm pool on,
  one process stays resident per session and receives each turn as a single
  line on stdin. Without it, a process is spawned per turn and resumed by
  thread id.
- **The MCP server** is spawned by each worker. It registers the tools the
  model can call. Every Messages operation it performs goes back to the daemon
  over a control socket, so the daemon stays the single owner of the bridge.
- **The dashboard** runs as its own process and talks to the daemon through
  sentinel files it drops in `data/` and the SQLite files they share.

## Boot order

`main()` runs top to bottom. The order matters in a few places, and those are
the ones worth knowing.

`main()` holds the order; each part it starts is wired in a file of its own
under `src/boot/` (`wire-sms.ts`, `wire-triggers.ts`, `monitors.ts` and so on).

1. Config is loaded and validated (`src/config/config.ts`, one file for each
   subject under `src/config/schema/`). The integration
   registry is built from `[integrations]`.
2. A log sink writes every log line to `logs/daemon.log` and to its channel
   under `logs/`, and hooks this process's outbound requests, child
   processes and fatal exception (`src/util/log-sink.ts`).
3. `chat.db` is opened read only, in WAL mode, with a prepared statement
   cache. Every reader in the process shares this one connection.
4. The bridge starts before anything that produces events, so events have
   somewhere to attach. The bridge control socket is served next.
5. `state.db`, `cron.db`, the address book and the contact aliases open.
6. Guest access, ghost preferences, the person maintainer, the skill curator,
   operator alerts and send verification are wired.
7. Recall (embeddings plus full text index) starts if enabled.
8. The session pipeline is constructed. SMS joins it if `[sms].enabled`.
9. The scheduler starts over `cron.db`. Integration runtimes start. Data
   triggers, refresh scripts and the reapers arm their timers.
10. **Catch-up runs before the watcher.** Orphaned inbound acks are replayed,
    then the whole `chat.db` backlog since the saved cursor is grouped per
    session and answered with one coalesced turn per chat. Only after the
    backlog drains does the cursor advance.
11. Recovery loops start strictly after catch-up, so they never race it.
12. The watcher starts. From here on, new rows in `chat.db` drive everything.

On `SIGTERM` or `SIGINT` the daemon stops timers, integrations, SMS, recovery
loops and recall, closes the bridge (Messages.app is left running), drains the
worker pool with a two second grace period, closes the databases and exits 0.

## One message, end to end

```mermaid
sequenceDiagram
    participant M as Messages.app
    participant W as watcher
    participant P as pipeline
    participant T as turn
    participant R as runner
    participant C as claude / codex
    participant D as deliver
    M->>W: new row in chat.db
    W->>W: decode, accept, compute session key
    W->>P: durable ack, then enqueue (or park if a turn is running)
    P->>P: debounce inside the session lock
    P-->>C: start the process meanwhile, if none is warm
    P->>T: handleBatch
    T->>T: enrich media, fetch links, recall, build history
    T->>R: envelope
    R->>C: one user line on stdin
    C-->>R: stream-json events, tool calls
    C-->>R: result
    R->>D: reply text
    D->>D: sanitize, markdown to plain text, chunk
    D->>M: send by chat GUID, idempotency key
    D->>D: verify the row landed in the right chat
    D->>T: bookkeeping, maintainer, coalesce check
```

### Arrival

`startWatcher` (`src/imessage/watcher.ts`) polls `MAX(ROWID)` every 200 ms
and drains rows past the saved cursor. `fs.watch` on `chat.db` and events from
the bridge only wake the drain early. `chat.db` is the single source of truth
for inbound; nothing arrives any other way. A half written row (no chat join
yet, or an attachment file still shorter than its declared size) blocks the
line for up to 10 seconds, or 120 for attachments, rather than being skipped.

### Decode

`rowToMessage` builds an `InboundMessage`. When `text` is null the body is
read from `attributedBody`, which is an Apple typedstream: find the NSString
marker, read the length, take that many bytes, prefer the longest candidate
that is valid UTF-8. Attachments are resolved to absolute paths and carry
Apple's on-device transcript when there is one. Reply threading comes from
`associated_message_guid`. Tapbacks are not turns; reactions to the bot's own
messages are surfaced into the next envelope instead.

### Accept

`shouldAccept` (`src/channels/turn/admission.ts`) drops the bot's own messages and
echoes, then `gateInbound` (`src/gating/allowlist.ts`) applies the allowlist.
DMs need to be on `allowlist.dm` (an empty list admits everyone) or arrive
through guest access. Groups need to be on `allowlist.groups` and mention one
of the configured names. Audio and video without a transcript pass through
for a second gate after transcription.

### Session key

`sessionKeyFor` (`src/sessions/key.ts`) maps a thread to a key such as
`imessage:dm:<handle>` or `imessage:group:<chat guid>`. Other namespaces are
`sms:`, `mirror:` and `agent:`. Rows keyed `trading:` or `orch:` are left by
removed features and are never acted on. Handles are normalised: IMCore tags them with `e:` for email or
`p:` for phone, and that prefix once made the bot answer its own messages.

### Park or enqueue

Routing is recorded, then a durable inbound ack is written to `state.db`. The
ack is cleared only when a turn has covered the row, so a crash mid turn
replays the message instead of losing it. If the session already has a turn
in flight the message is parked in `data/state/pending/<hash>.jsonl`; a bare cancel
word aborts the in-flight turn. Otherwise it is enqueued.

### Debounce

`SessionPipeline` (`src/channels/pipeline.ts`) keeps one bucket per session.
Each new message resets an idle window (1.5 s by default, shorter for voice,
longer for a bare attachment) up to a hard cap. The flush happens inside the
session lock, so anything arriving while it waits joins the same batch.

### The turn

`handleBatch` resolves the guest tier, scaffolds the person or group file,
makes sure the session's sandbox directory exists, and drains any reply stuck
in the outbox before it thinks about calling the model. Enrichment runs in
parallel: copy received attachments into the sandbox, probe and transcribe
media, prefetch links, and run auto-recall. History is built from `chat.db`,
segmented at 30 minute gaps; DMs get history only on a cold start.
`buildEnvelope` (`src/channels/envelope.ts`) renders the framed block the
model sees. What the harness adds comes first, in an aside that a later
compaction leaves out (`src/util/aside.ts`): history, recall blocks, reactions,
recent sandbox media. Then a header with venue, time and gap since the last
message, the participants, attachments and transcripts, reply parents, fetched
links, and finally the messages.

### The model

`runModel` (`src/model/runner.ts`) picks Codex for `gpt-*`, `o*` and `codex*`
model names and Claude Code for everything else. Switching provider drops the
provider thread id; the next turn is a cold start seeded from persona, recall
and history, so the visible conversation stays continuous.

`runClaude` (`src/claude/runner.ts`) builds the argv for headless Claude Code
(`-p`, stream-json in and out, bypass permissions, the MCP config, the model
and effort, and an appended system prompt). With `[claude.pool]` on, a
`WorkerPool` keeps one resident process per session, keyed by everything that
would otherwise force a respawn: sandbox, browser access, guest tier, model,
effort. A turn is one user line on stdin, read until a result event. Stream
events drive the typing indicator, liveness heartbeats, per-call context
measurement and tool logging. A failure is classified and handed to a healer
for exactly one retry.

### Tools

Each worker spawns `bun src/mcp/server.ts`. The server registers the tool
loadout for that session (see [tools.md](tools.md)) and performs every
Messages operation by calling back into the daemon over the control socket.
`protectStdout` redirects the console to stderr, because stdout is the
JSON-RPC stream and a stray log line would corrupt it.

### Delivery

`deliverReply` (`src/channels/deliver.ts`) sanitises the text (thinking
markers, role labels, the `KEEP_QUIET` sentinel), converts markdown to plain
text, and chunks at 1800 characters with code fences kept intact. Chunks go
out 400 ms apart. `sendMessage` addresses by chat GUID, never by service name,
and uses one idempotency key across up to four attempts.

After a send reports success, `verifyDelivery` polls `chat.db` for the message
GUID. If the row landed in one of the bot's own handles while it was meant for
someone else, that is a misdelivery. The bridge also refuses before sending
when the resolved chat is not the addressed one (`chat_mismatch`). Either
case gets two soft resends and then goes to the outbox so the model is not
called again on a wedged send. Permanent failures schedule an undelivered
notice instead.

### Bookkeeping

One row per model invocation goes into `spend.db` with the CLI's own cost
figure. The session row is updated, sent attribution recorded, retries
cancelled, and the ghost observer and person maintainer are notified. If
messages arrived mid turn, the turn re-runs with its draft up to three times
so the reply answers everything at once. Leftover pending messages are
re-enqueued and the inbound acks cleared. If the measured context crossed the
compaction threshold, a compaction is deferred until after delivery.

## Module map

| Directory | What lives there |
|---|---|
| `src/main.ts`, `src/boot/` | `main.ts` is the order things start in; `boot/` wires each of them, and has catch-up, the resource governor and the recall process |
| `src/imessage/` | chat.db reader, watcher, decode, bridge host and control socket, send, verify, reactions |
| `src/gating/` | Allowlist, mention detection, guest admission |
| `src/sessions/` | Session keys, `state.db`, locks, contacts, which conversations are on a call |
| `src/channels/` | Pipeline, turn (`turn.ts` is its course, `turn/` its parts: admission, lookups, envelope, delivery, a failed run), envelope, history, deliver, coalesce, barge-in, the queue of messages parked behind a turn |
| `src/model/`, `src/claude/`, `src/codex/` | One module in three folders. `model/` holds the contract, the dispatcher and what both backends share: system prompt, persona loader, MCP config, the worker ledger, failure classes. `claude/` and `codex/` are the backends, each with its runner and its own healers |
| `src/mcp/` | The MCP server and every tool the model can call |
| `src/memory/` | Vector store, indexer, auto-recall, embedding providers, and both ends of the talk with the recall process (`src/boot/recall-process.ts`) |
| `src/persona/` | Person files, maintainer, consolidator, archiver, self memory |
| `src/ghost/` | Proactive outreach: observer, budgets, the queue and the firing path |
| `src/cron/`, `src/scheduler/` | `cron/` is the job store every subsystem writes to. `scheduler/` runs a job when it fires |
| `src/triggers/`, `src/refresh/` | Data-driven and deterministic wakeups |
| `src/relay/` | Messages one session sends into another |
| `src/recovery/` | Sweeper, recovery turns, fallback, outbox drainer |
| `src/watch/`, `src/security/watch/` | The security watch. `security/watch/` is what a tool call means and the tripwires over it, pure and low in the layering. `watch/` is the service: the listener workers report to, the judge, incidents, lockdown |
| `src/spend/`, `src/credits/` | Spend ledger, per-person generation credits |
| `src/sms/` | Twilio channel on the shared pipeline |
| `src/guests/` | Campaign keys, vouching, caps |
| `src/agents/` | Jobs, the helpers working on them, their channel, how many run at once |
| `src/background/` | Everything running in the background, in one place: tool jobs, the sweep that settles and starts work, the one list of it |
| `src/media/` | Transcription, video understanding, generation, resize and transcode |
| `src/skills/` | Skill discovery, consent, curation, announcements |
| `src/integrations/` | Registry, manifests, access control, optional exports |
| `src/alerts/`, `src/announce/`, `src/web/`, `src/util/` | Operator alerts, capability announcements, SSRF-guarded fetch, shared helpers |
| `cli/` | The `edmund` command |
| `dashboard/` | Operator dashboard, per-person portal and [the website](website.md) |
| `integrations/`, `skills/`, `persona.example/` | Optional packages, the skill catalog, the persona template |

## Layers

The modules under `src/` sit in layers, and a file imports at runtime only
from its own module or from a lower layer. `tests/architecture.test.ts` holds
the list and fails on an import that runs the other way, on a new folder
nobody placed, and on a new import cycle between files.

| Layer | Modules |
|---|---|
| Entry surfaces | `boot`, `mcp`, `scheduler`, and `main.ts` above them all |
| Features that use other features | `background`, `ideation` |
| Features on the pipeline | `calls`, `credits`, `evals`, `ghost`, `recovery`, `watch` |
| The turn pipeline | `agents`, `channels`, `relay` |
| The website | `webchat` |
| What a turn recalls | `memory` |
| What a turn reads and schedules | `cron`, `persona`, `skills`, `topics` |
| The model runtime | `model` (with `claude`, `codex`), `alerts`, `gating` |
| Transports and registries | `imessage`, `sms`, `grok`, `integrations`, `guests`, `security`, `announce`, `triggers`, `connections` |
| State and local services | `sessions`, `spend`, `media`, `voice`, `web`, `refresh`, `concierge`, `portal`, `shelf` |
| Foundation | `util`, `db`, `config`, `tools`, `jev` |

`import type` is not counted, because it is erased before anything runs.
One import runs against the layering and is listed in the test with the
reason it stays.

A file that needs something from a higher layer is saying one of three
things: what it needs belongs lower, the file itself belongs higher, or the
higher layer should hand the thing in, the way `main.ts` hands each subsystem
its stores. Before this was enforced, 20 of the 48 modules depended on each
other in one knot. The files held only two import cycles between them; it
was where they had been put that tied the knot.

## Paths that are not yours to move

Two kinds of path are used by things the compiler cannot see.

**Entry points.** launchd agents, generated MCP configs, skills and the CLI
start `src/main.ts`, `src/mcp/server.ts`, the scripts under `scripts/` and a
few others by path. The architecture test lists them and checks they exist.

**What sandbox scripts import.** The assistant writes scripts in its
sandboxes, and some import harness source by absolute path. Nothing in the
repository can see those imports, so the compiler, the linter and knip all
report such an export as unused. `tests/sandbox-api.test.ts` lists every
module and name those scripts import, measured by searching the sandboxes.
To move one, leave a re-export at the old path or update the scripts first.

## How the processes talk

- **Bridge control socket** (`data/` path from `controlSocketPath`): the MCP
  server and other subprocesses invoke Messages operations through the daemon.
- **Kick files**: the dashboard drops `people-maintainer.kick`,
  `pool-flush.kick`, `recall-reindex.kick` or `recovery-sweep.kick` in `data/`
  and the daemon acts within a few seconds.
- **Status files**: `pool-stats.json` and `resource-status.json` are rewritten
  atomically every few seconds for the dashboard to read.
- **Shared SQLite**: the dashboard opens the same spend, state and cron files
  read side.
- **One-shot cron**: integrations, relays, agent completion, triggers and
  recovery all wake a session the same way, by inserting a cron row and poking
  the scheduler. There is no private route into a session.

## What is on disk

Everything the runtime writes lives in four ignored directories.

**`data/`**: state. Nothing sits loose at the top: four group folders, and
one folder for each feature that keeps files of its own.

| Folder | Holds |
|---|---|
| `db/` | Every SQLite database. `state.db` (sessions, cursor, acks, outbox, routing, guests, SMS, credits, ghost preferences), `cron.db`, `spend.db`, `recall.sqlite`, and one each for agents, background jobs, triggers, refresh scripts, alerts, announcements, errands, calls, ideations, the mirror and model results |
| `run/` | Written at every start and meaningless after a stop: generated MCP configs, the bridge socket, `pool-stats.json` and `resource-status.json`, `*.kick` requests from the dashboard, tunnel addresses, the worker ledger, call audio sockets |
| `secrets/` | `dashboard.secret`, tunnel tokens, the signing keychain, the voice lab's certificate |
| `state/` | Small durable files: skill records, addressing decisions, cursors, page mounts, `pending/<hash>.jsonl` (messages parked behind an in-flight turn) |
| `calls/`, `computer-use/`, `evals/`, `grok/`, `ideations/`, `instant-share/`, `kitchen/`, `media/`, `models/`, `plugins/`, `printer/`, `shelf/`, `sms-media/` | A feature's own files |
| `.trash/` | What `edmund data clean` moved aside, for thirty days |

The layout is declared in `src/util/data-layout.ts`, and a test fails when
the code builds a path that is not in it.

**`logs/`**: every log, and nothing else.

| Path | Holds |
|---|---|
| `daemon.log`, `dashboard.log` | The operational logs, today's lines |
| `<channel>/<day>.jsonl` | The same events by channel, one JSON record a line |
| `daemon/`, `dashboard/` | Earlier days of the operational logs |
| `services/` | What launchd and the tunnel scripts capture: raw stdout and stderr |
| `archive/` | What predates rotation; kept until you remove it |

**`persona/`**: identity, venue rules, per-person and per-group memory,
archives, session transcripts. See [memory.md](memory.md).

**`sandbox/<slug>/`**: one directory per session, the worker's working
directory and its only writable tree. Received media, generated media,
proactive drafts, mission notes and sub-agent results live here.
