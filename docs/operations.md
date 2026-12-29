# Operations

Running it day to day: services, logs, spend, sessions, backup, upgrade.

## Services

Everything runs as user LaunchAgents, so it starts at login, runs as you, and
restarts on crash. `scripts/launchd/service.sh` renders the tracked plist
templates into `~/Library/LaunchAgents/`, substituting the repository and home
paths, and the `edmund` command wraps it.

| Label | Runs | Log |
|---|---|---|
| `com.edmund-harness` | the daemon, through `run-daemon.sh` which sources `.env` | `logs/daemon.log` |
| `com.edmund-harness.dashboard` | operator dashboard and portal | `logs/dashboard.log` |

Two things about the daemon plist. It launches `bun` through a bash wrapper
because launching bun directly as the program hung at startup. And it sets
`ProcessType Interactive`. `Background` pins the daemon and everything it
spawns (model workers, MCP servers, Messages) to the efficiency cores with
throttled I/O, and `Adaptive` never leaves Background for this daemon. A test
pins the template, and the daemon logs `[boot] qos` when it finds itself
throttled anyway.

`edmund stop` unloads the jobs and waits until their processes are gone;
they stay stopped until `edmund start` or the next login. `edmund kill`
removes the jobs, so a login does not start them. `edmund restart` restarts
them all at once and waits for each to be ready. `edmund start --local
--harness` runs the daemon in the foreground for a debugging session after
removing its launchd job, and `edmund start` puts it back.

What survives a stop or a restart of the machine, and how:

| what was running | on `edmund restart` | on `edmund stop`, a reboot or a crash | at the next start |
|---|---|---|---|
| a turn answering a message | stopped with the daemon | stopped | the message is replayed to the same conversation (`src/boot/catchup.ts`) |
| a sub-agent or a team | carries on: its runner is detached | paused by `stop`, killed by a reboot | started again in the conversation it was in, told it was cut off (`src/agents/resume.ts`): at most twice a run, and not when it was last heard from over a day ago |
| a background tool job | carries on | carries on through `stop`; killed by a reboot | a finished job's wake-up is delivered; a killed one is reported to its conversation as failed, to be offered again |
| a scheduled job not yet due | kept | kept | fires when due, or at once if it came due meanwhile and is within its grace |
| a scheduled turn in flight (a reminder, a sub-agent's or a background job's result) | stopped with the daemon | stopped | launched again, and told it was cut off if its turn had begun (`src/scheduler/replay.ts`): at most twice a fire, never when its turn had already run to its end, and a recurring job only within its grace |
| the security watch over a sub-agent | back as soon as the daemon is: it answers on the same port with the same key | not needed: the agent is stopped too | a resumed agent is started with the watch's address like any other |

Messages.app is left running through all of these, and the next daemon
adopts it: the bridge inside it dials the daemon's socket the moment the
daemon binds it. A Messages that is not running is launched at once, without
the 8 s wait for something to dial in.

The dashboard's Stop, Start and Restart buttons act on the daemon alone,
through the same script: a daemon stopped there stays stopped, and its
sub-agents carry on rather than being paused.

Three things about launchd that the commands are built around, each measured
with a throwaway job on 2026-11-29 (`scripts/launchd/service.sh` has the
numbers): it will not start a job twice within the job's `ThrottleInterval`
and blocks a `kickstart` for the rest of it; a `bootstrap` starts the job at
once whatever ran under that label a moment earlier; and a SIGTERM to a
KeepAlive job stops it for 25 ms.

The daemon refuses to start if a foreign process holds its port, and kills
stray copies of itself first, so a foreground run and a launchd run do not
fight over the watcher.

## Logs

There are two kinds of log, written from the same events.

**The operational log**, `logs/daemon.log`, is every line in the order it
happened: the daemon, the MCP servers (prefixed `mcp[<session>]`) and
sub-agents (prefixed `agent[<id>]`). Each line is a timestamp, a level, a
scope tag, and key value pairs. Read it with `edmund logs`, which shows who
each turn is for, one line per model step, subagents and wake-ups, with the
heartbeat noise hidden (`--all` for every line). The useful habit is
`edmund logs -f --session <name or handle>`, which follows one conversation.

Hidden with the noise is trouble the daemon is already handling: a trigger
check that failed and will be retried (it shows from the fifth failure in a
row, when the operator is alerted), a site asking for fewer requests, and a
memory restart held back until a running turn ends. What stays visible is
what did not resolve: the alert-level failure, the restart that happened,
recall that cannot run.

**The channels**, `logs/<channel>/<day>.jsonl`, hold the same events
filed by subject, one JSON record a line with its fields intact, plus the
things that are recorded and never printed. `edmund logs channels` lists them
with their sizes.

| Channel | What it holds |
|---|---|
| `model` | Model turns: workers, the pool, tool use as the model asked for it, usage, compaction |
| `tool` | Tool calls as the MCP servers ran them, including screen control |
| `message` | Messages in and out: the watcher, the bridge, sends and their verification, SMS |
| `cron` | Scheduled jobs: fires, skips, retries, wake-ups, refresh scripts, recovery sweeps |
| `trigger` | Data triggers: armed, evaluated, fired |
| `ghost` | Proactive work: the ghost's decisions and fires, ideation pages, announcements |
| `agent` | Sub-agents and background jobs |
| `memory` | Recall, the memory maintainers, archiving and consolidation, skill curation |
| `call` | FaceTime calls, the transcriber, the turn detector, speech |
| `integration` | Printer, mirror, radar, Grok, portal, dashboard, credits |
| `security` | Inbound gating, guest tiers and caps, addressing decisions, refused sends and actions, and every 401, 403 and 429 a server answered |
| `net-out` | Every HTTP request a harness process made: host, path, status, duration |
| `net-in` | Every HTTP request a harness server answered: server, method, path, status, duration, caller |
| `browse` | What the model opened on the web: pages, fetches, searches, addresses in shell commands |
| `flight` | What each turn's tool calls reached outside this machine, opened or changed for good, and what they tripped ([the security watch](watch.md)) |
| `proc` | Every child process (command, pid, exit code or signal, duration) and the process tree as the system reports it |
| `resource` | Memory, CPU, GPU, swap, disk and thermal state once a minute, with the largest processes |
| `system` | Start-up, shutdown, alerts, process exits, and the logger's own notices |
| `error` | A copy of every warning and error from every channel, and any exception that ended a process, with its stack |

`net-out`, `net-in`, `browse`, `flight`, `proc` and `resource` are channel only: they
would bury the operational log, so they are not in it.

### When something goes wrong

Start from the error and widen:

```bash
edmund logs errors --since 2h          # every warning and error, from every process
edmund logs trace model_turn_ab12cd    # one turn, across every channel, in order
edmund logs trace sam --at 14:05       # one conversation, five minutes either side
edmund logs resource --since 30m       # what the machine looked like
edmund logs net-out --grep openrouter  # one upstream
```

Every record carries the conversation it belongs to and the turn (`turn
start` in the `model` channel names it; a scheduled job's turn is the job's
id). A trace gathers a turn's records from every channel: the message that
started it, the recall, each tool call, each outbound request it caused, what
it opened on the web, the send and its verification. It adds what belongs to
no conversation and still explains one: the resource samples, server requests
and errors in the same window. `--all` adds everything else in the window,
`--json` prints the records as they are stored.

### Who is at the door

Everything a person or a program on the internet can reach passes through one
of the harness's servers, and each request is one `net-in` record: the public
router (kitchen sites, shelf links, pages, and whatever the assistant has
mounted behind it), the portal, the dashboard, the SMS and Grok webhooks, the
printer pages, and the site server that serves a shared artifact through a
tunnel of its own. A record says which server answered, which public name the
request was sent to, the address and country it came from, what kind of
client the user agent claims to be (browser, link preview, crawler, tool,
scanner), and which known probes it matches.

Known probes are the things asked of every address on the internet: a
secrets file (`/.env`, `/.git/config`), the admin page of software that is
not installed, a router's setup form, a path that climbs out of the site, an
injection in the query. The query is read to decide and never stored; the
record keeps only the names of what matched.

Each client is also watched over ten minutes, and gets one line in
`security` when it does one of these, not one line a request:

| Event | When |
|---|---|
| `scan` | 5 requests matching known probes, or 20 different addresses that are not there |
| `brute-force` | 8 requests refused (401 or 403) |
| `flood` | 300 requests in a minute |

A flood or a brute force is also sent to the operator as an alert. A scan is
the internet's weather and is only recorded.

```bash
edmund logs traffic                 # the last 24 hours, summed
edmund logs traffic --since 7d
edmund logs security --since 2h     # every probe, refusal and flagged client
edmund logs net-in --grep site.example.com
```

`edmund logs traffic` sums the period: requests by server, by the public name
they were sent to, by kind of client and by country; the clients that probed
most; what was flagged; the hours that stand far above the others; and what
is reachable from outside this machine.

That last part is its own record. Every five minutes the daemon lists each
`cloudflared` tunnel with the local address it publishes, and every TCP port
this account's processes have open that is not bound to loopback. The first
reading of a day is written whole; after that a tunnel or a listener that
opens is a warning in `security`, and one that closes is noted. It is how a
tunnel the assistant opened for one afternoon, and nobody closed, gets seen.

Not covered: a program that listens through a tunnel of its own and is not
the harness's site server. Its tunnel shows in the inventory; its requests
are in nobody's log unless it sits behind the public router (`registerMount`),
which is where a page that should be watched belongs.

### What is kept out

Request and response bodies and headers are never recorded, and neither is
the query string of a request in `net-out` or `net-in`. `browse` keeps a
page's query, because it is often the page, with the values of parameters
named like credentials hidden. A long opaque path segment (a share token, a signed id) is cut to six
characters. A command line keeps the program and its first four arguments,
each cut at 60 characters, with the value after a flag named like a
credential hidden. A field is replaced with `***` when it is named like a
credential and holds a string that is not a session key or a quantity.

In `net-in`, a successful GET the same caller repeats within a minute is
counted, not repeated: the first is recorded as it happens and the rest as
one line with their number and timing. An open dashboard tab would otherwise
write a quarter of a million identical lines a day. A request that changes
something, and one that is refused or fails, is always its own record.

A stranger can ask as often as they like, so what they can have written down
has an end (`src/util/access-log.ts`): a path is cut at 200 characters, one
client (an IPv6 /64) has 2,000 records in ten minutes, and past 256 MB in a day
what comes through a tunnel is only counted. What somebody signed in to the
website does and refused tries at signing in are written whatever the others
used up. The first time a limit is reached is a line in `security`, which the
size limit on the whole log folder does not delete.

### What they cannot see

Requests made by a child process: the model CLI talking to its API, the
browser, a script the model wrote. `model` and `browse` record those from
what the model reported doing. A child process shorter than the gap between
two samples appears as its exit record only when this process started it.

### Rotation and size

Days are UTC, like the timestamps. When the day changes `daemon.log` is moved
to `logs/daemon/<day>.log` and a new one started; `edmund logs` and the
dashboard follow the new file. `[logs]` in the config sets the rest: files
are compressed after `compress_after_days` (2), removed after
`retention_days` (30), and the whole of `logs/` (the archive excluded) is held under
`max_total_mb` (2048) by dropping the oldest days. The daemon does this
hourly; `edmund logs tidy` does it now.

`logs/archive/` holds what predates rotation and what was copied out of
a log some other program appends to. Nothing removes it but you.

launchd keeps the daemon's raw output in `logs/services/launchd.out.log` and
`logs/services/launchd.err.log`. Under launchd the daemon no longer prints its log
lines there as well, so those files hold only what bypassed the logger: lines
from before logging started, a child's inherited output, and a runtime crash
report. One over `capture_max_mb` (20) is compressed into the archive and
emptied.

A line of one shape repeated more than 200 times in ten seconds is cut off
and counted (`[log] suppressed N more lines …`), and while it keeps coming
gets five lines per ten seconds. Three months of ordinary operation peak at
31. This exists because one scheduler bug wrote the same line 7.7 million
times in 28 minutes.

Turn debug logging on with `EDMUND_LOG_LEVEL=debug` in `.env`, or
`scripts/launchd/service.sh debug on`, which edits the tracked plist template
and reinstalls; remember to turn it off before committing.

## The data folder

Nothing sits loose at the top of `data/`: databases are in `db/`, files
rewritten at every start in `run/`, tokens and certificates in `secrets/`,
small durable files in `state/`, and each feature that keeps files has a
folder of its own ([architecture](architecture.md#what-is-on-disk) lists them).
Logs are not in it at all; they are in `logs/`.

`edmund data audit` holds the folder against the declared layout
(`src/util/data-layout.ts`): what each entry is and what writes it, what is
still in the old flat layout, what a removed feature left behind, what is a
backup somebody made by hand, what is stale (undeclared, and empty for 30
days), and what nothing accounts for. `edmund data clean` shows what it would
move aside and `--apply` does it: retired and stale entries and backups older
than 30 days go to `data/.trash/<day>/` and are deleted 30 days later, and old
files in a declared cache are removed. An entry the layout does not know is
listed and never touched, and neither is a file a process still has open.

A folder from before 2026-11-25 has everything at the top. The daemon, the
dashboard and the public router refuse to start on one, because opening the
databases where they now belong would find nothing there. Stop every service,
then `edmund data migrate` to see the moves and `edmund data migrate --apply`
to make them. It is renames on one disk, overwrites nothing, stops before
moving anything if a database is open somewhere, and can be run again. A log
some other program still has open (a tunnel that was not restarted) is left
in place and moves the next time, once that program has restarted.

## Spend

`data/db/spend.db` has one row per model invocation with the CLI's own cost
figure, the session, the subsystem (turn, cron, agent, ghost, maintainer,
catch-up and so on), duration and measured context. A daily rollup table sits
beside it. The dashboard Overview reads both. There is no estimation anywhere;
if the CLI did not report a cost, the row has none.

To see your own cost curve, group turns by context bucket and take the median
cost per bucket. The shape you will find, and what to do about it, is in
[costs.md](costs.md).

## Sessions

`edmund sessions list` shows every conversation with who, kind, last inbound
and outbound, the provider thread id, and the last failure class with heal
attempts. `edmund sessions pending` shows orphaned inbound acks, which is what
a message that never got a turn looks like.

State is in `data/db/state.db`. Do not edit it by hand while the daemon runs.

## Interventions

| Situation | Do |
|---|---|
| A conversation is stuck with an unanswered message | Read `edmund logs --session`, then `edmund sessions invoke <key>` |
| The provider thread is confused or too long | `edmund sessions reset <key>` for a cold start next turn |
| A worker is misbehaving | Dashboard, Daemon page, flush the pool; or restart the daemon |
| Sends are refused with `chat_mismatch` | Do not relax the guard. Restart Messages through the daemon (it will do so itself), and check `chat.db` for where earlier sends landed |
| Someone should stop hearing from it proactively | `edmund sessions brownnose disable <key>`, or they can do it in their portal |
| Somebody must not use the assistant any more | Put them in `[allowlist] blocked`; see [Blocking somebody](#blocking-somebody) |
| A person wants their data gone | Their portal has erase actions, and says what stays; or delete their person file and sandbox and `edmund sessions wipe <key>` |

## Blocking somebody

```toml
[allowlist]
blocked = ["+15550100009"]
```

Save the file. Within a few seconds, and without a restart, everything is off
for that person, and nothing of theirs is deleted.

| | While blocked | Once unblocked |
|---|---|---|
| What they write, anywhere | Not answered, and they are not told | What comes from then on is answered. What they wrote meanwhile is not |
| A turn or a call in progress | Stopped, hung up | |
| Reminders, watches, results of work in progress | Held | Run. One that is late follows its own rule for being late |
| Replies waiting to be sent | Held | Sent |
| Portal, shelf, uploads, built pages, print pages, quick shares, sign-in pages | "Not found" | The same links work again. A quick share still ends at its own expiry |
| The website | Refused | Still signed in |
| A page they share with others, a group they are in | Goes on for the others | |

He is told not to bring the matter up, look into it or give a reason, for two
weeks in every turn of that conversation and beside each unanswered message for
good. STOP and HELP to the text line are still acknowledged, as carriers
require. A site published somewhere else is outside the harness and stays up.

`logs/daemon.log` says who is blocked at each change (`[blocked]`), and
`data/state/blocked-periods.json` keeps when.

## Alerts

`[alerts].operator_handle` receives iMessages that bypass the model: an outbox
stuck for ten minutes, a healer failing repeatedly, a data trigger failing five
times in a row, the recall embedder failing for five minutes, a runtime crash
found at the next boot, a lock held silently past its lease, the daily credits
liability check. They are deduplicated per signature within
`min_interval_minutes`. The dashboard Alerts page lists and mutes them.

An expired Claude login alerts at once with the fix (`claude`, then `/login`),
and scheduled jobs that failed on it retry on a doubling schedule for about
eight hours. A Claude CLI update that fails the canary alerts too.

## Weekly review

`edmund review [--days 7] [--sample 40]` writes `data/evals/reviews/<date>.md`: DM
reply times, DMs unanswered after a day, every correction people sent,
control words that reached a person, background failures from the log, and a
sample of real exchanges to mark pass or fail with the first thing that went
wrong. Reading it is the loop that keeps quality from drifting; the counts
alone prove nothing.

## Backup

Nothing stateful is in git. Copy these directories:

- `config.toml` and `.env`
- `persona/` (the assistant's memory; treat it like a journal)
- `data/` (every database, the logs, the generated MCP configs)
- `sandbox/` (received and generated media, mission notes, agent results)
- `skills/instant-share/.config/` if you use that skill

The dashboard writes `config.toml.bak-<timestamp>` before every settings
change, and its writer drops inline TOML comments. Keep a hand edited copy if
you care about them.

`git revert` cannot undo a change to any of these. When a rollback of code
also needs a rollback of state, do both.

## Upgrade

1. `git pull` and `bun install`.
2. If the bridge changed: in its repository, `touch native/src/*.m && npm run
   build`, confirm a `clang` line, and expect it to take effect on the next
   Messages launch.
3. If `dashboard/web` or `dashboard/user-web` changed: `bun install` in that
   directory, then `bun run dashboard:build` or `bun run portal:build`.
4. Diff `config.example.toml` against your `config.toml` for new sections.
   Missing sections take their defaults; unknown keys are ignored.
5. `edmund restart`, or per target.
6. Watch the boot banner and the first few turns.

## Tunnels

Three optional Cloudflare tunnels: a named tunnel for the user portal
(`scripts/setup-portal-tunnel.sh <hostname>`), a named tunnel for the SMS
webhook, and an on demand quick tunnel for the full dashboard
(`scripts/dashboard-tunnel.sh up`, which expires). The portal and payment
routes are the only thing the public listener serves; the PIN gated dashboard
should not be exposed except on demand.
