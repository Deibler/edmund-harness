import { log } from "./src/util/log.ts";
# edmund-harness — working notes for agents

Read this before changing anything. Everything here was verified in the repo or
measured from a live deployment, not recalled. Dates are absolute. Deployment
specific numbers (spend, usage, named people) live in the gitignored
`CLAUDE.local.md`, which Claude Code reads alongside this file.

---

# PART 1 — Landmines

## `log` may be shadowed by a shell function
On some Macs `log show` silently returns **nothing** because a zsh function
shadows it. Use `/usr/bin/log`. Keep windows narrow (`--last 10m`); multi-hour
queries hang. The macOS unified log held the answer to a months-old delivery
bug that nobody had looked for because the command appeared to work.

## `make -C native` in imcore-bridge does not always recompile
It sometimes only re-signs, so source changes never reach the dylib. **Always
`touch native/src/*.m` first**, and confirm a `clang` line appears in the
output. Three "this fix didn't work" conclusions in one session were about code
that was never built.

## `config.toml` and `persona/` are gitignored
Changes to either are local to the machine and are not recoverable from the
remote. `config.example.toml` *is* tracked; document new config there.
Gitignored state also escapes `git revert`, so a revert can leave the system in
a mixed state: sweep `persona/` and `data/db/state.db` session bindings too.

**Never paste a real key into `config.example.toml`.** It is tracked and
pushed. It has happened by hand and was caught only by reading the diff. Check
`git diff config.example.toml` for anything that is not a placeholder before
every push.

## Outbound message text is not in `message.text`
It is in `attributedBody` (typedstream). Parser: find
`NSString\x01\x94\x84\x01+`, read one length byte (or `0x81` + uint16 LE), then
that many UTF-8 bytes. Without this, every query of the bot's own messages
returns empty and the conversation looks one-sided. An ad-hoc parser that
returns empty on rich-text bodies makes a delivered message look unsent; check
`is_delivered` instead.

## Running the tests: in parallel, with `./` paths
`bun run test` runs every test file in six worker processes (`--parallel`):
about 30 s on the Mac mini (2026-12-31, 534 files, 6,850 tests; 58 s that
morning, when 35 files waited for debounces and silences in real time). The
wall time is bounded by the sum of the files' times over six, and by the
slowest file. Tests that start Chrome are the slow ones: give them a file of
their own (Wrapped's three share `_world.ts`).

`bun run test:changed` runs only the files whose imports reach a file
changed since `origin/main`; it cannot see a test that reads a source file
as text (the source checks), so it is for iterating, not for a push.
`bun run ci` runs everything CI runs, on the committed tree in a throwaway
worktree with the example config, in about 30 s: run it before a push.
In the checkout itself the tests read the live `config.toml`.
`tests/prompt-budget.test.ts` measures the real persona, so it says something
only there: in CI and in a worktree its whole-prompt half is skipped, and on
2026-12-29 it had been failing here since a merge that passed everywhere else.

A pull request in CI runs the test files that would read something else than
when they last passed there or on `main`; `main` runs all of them after a merge
(`scripts/test-cache/`, "Which tests run" in `docs/development.md`). What each
test reads is recorded as it runs, and what cannot be followed runs every time.
Measured 2026-12-31 over the last 60 merges: 70% of the test time on average, a
quarter or less for 7 of them, since many tests load most of `src/`. Three
things that are easy to get wrong:

- **Name no folder in it.** The first draft listed two front ends to leave out,
  and the next one would have had to be added by hand. What it goes by comes
  from what was read, what git tracks and what GitHub says.
- **A test that leaves a file in the checkout is run every time, and so is each
  one that sees the file.** Three tests opened `data/db/state.db` here, which on
  the live machine is the live database.
- **Check it by breaking things.** Break, remove and add files at random in a
  copy and run what the plan leaves out: nothing of it may fail.

The static checks, the front ends and the audit run on Linux
(`.github/workflows/ci.yml`). Every install starts from a cache of the
downloads: a cold `bun install` took 12 s or 367 s depending on the registry
that minute.

Run test files by path, with the `./`. Without it bun reads the argument as a
name filter over the whole checkout: it also runs the stale copies in the
`sandbox/*/wt/` worktrees and vendored specs, and holds about 14,000 file
descriptors open, which leaves child processes' piped output empty (the
ffprobe round-trip then fails). Measured 2026-09-23: 30 descriptors by path
against 14,290 by filter. `tests/test-invocation.test.ts` holds the package
scripts and CI to it.

## A test may not count on the machine being quick
In December 2026, 15 of 74 runs in CI failed, and hardly a test failed twice:
each stopped a change that had not touched it. A CI machine stops a process
for a second and lets it go on, and everything it was waiting for comes due at
once. By then "150 ms into the sentence" is after its end, a stand-in that
"takes 300 ms" has finished, and a test that took 0.1 s here takes 5.3 s.

- **A debounce, a silence, a timer, a retry: a clock of the test's own**
  (`inItsOwnTime` for a file, `onItsOwnClock` for one test,
  `tests/helpers/clock.ts`). It moves on only when there is nothing left to
  do, so a frozen machine freezes it too. It also took `calls-manager` from
  22 s to 0.3 s. Another process keeps real time: hold the clock still for it
  with `inNoTime`.
- **Something that has to happen: `until`** (`tests/helpers/wait.ts`). It has
  one limit, 30 s, and none to give: a short one saves nothing when the test
  passes. Twenty files had a copy with a limit of 1 to 4 s; one of them gave
  up without a word on something that never happened at all.
- **A stand-in that is busy waits to be let go**, by a file the test writes
  (`heldAt` in `worker-mid-turn`), not for a number of milliseconds.
- **Something that must not happen needs a last event to wait for.** On a fast
  clock "nothing was shown" is true before anything has arrived
  (`turnIsOver` in `webchat-channel`).
- **A server a test starts is on `127.0.0.1`.** Without a hostname
  `Bun.serve({ port: 0 })` is on every address, and macOS then gives another
  test's server the same port on `127.0.0.1`, which answers in its place: a
  shelf that has no such answer said 401, once in 16 runs.
- **How much work something is, is processor time** (`workMs`,
  `tests/helpers/speed.ts`). On its own clock a file's `performance.now()` says
  nothing about speed, and the wall clock says what else was running.

`bun run test:stalls [files]` stops the test processes and what they start at
random moments, seeded, so a failure can be asked for again. CI does it three
times to every test file a pull request adds or changes, and
`tests/steady-tests.test.ts` refuses the forms that can be seen by reading: a
private `until`, a limit under the 180 s every test has (`tests/_setup.ts`), a
limit on elapsed real time, a server on every address. **When a test fails that
you did not touch, do not run it again: run it with `test:stalls`.** Three
failures in two days that looked like this were a fault in the page itself
(Wrapped's chapters were measured before a late font moved them).

Files run side by side, so a test must not depend on what another file is
doing either. **Compare the failing set, never the count.**

## A check that reads source goes blind when the code moves
Many tests read a source file as text, and some of them say that something is
*not* there: no file builds a pause command, one place opens the
camera, the daemon does not load the recall index. When `tools.ts` was split
on 2026-12-31 those looked at a file with nothing left in it and passed. A
check for something present fails when its code moves; a check for something
absent goes quiet. Four had, found by breaking each rule in the file the code
had moved to. So when a file is split, search the tests for its name, give an
absence check the folder and not the file, and see it fail once.

## `sandbox/` and `persona/sessions/` may be symlinks to another disk
Keeping the old paths as symlinks keeps every absolute path in cron jobs,
venvs, worktrees and the databases valid. Two things depend on it.

First, Claude Code names a transcript folder after the cwd it sees, which is
the *resolved* path (`-Volumes-<disk>-sandbox-…`, measured 2026-10-25). The
harness reads the logical name. `ensureSessionLink` links both names to one
folder; without that, every resume finds nothing and the conversation starts
over.

Second, the daemon refuses to boot when either link dangles
(`src/boot/storage.ts`).

When copying a sandbox, remember that Edmund mounts disk images *inside*
sandbox folders. `rsync -a` walks into those mounts, so detach them first.

## The CLI will not write through a linked session folder
Claude Code saves what is too long to show inline (a tool result over its
token limit, a hook's output over 10,000 characters) to `tool-results/` under
the session's folder in `~/.claude/projects/`, and refuses when any folder on
the way is a link: `tool-results path refused: … is a link or not a
directory` (CLI 2.1.332 checks each one with `lstat`). Every conversation's
folder there is a link into `persona/sessions/`, so here that save always
fails. Measured 2026-11-25 over the transcripts kept: 17 of 42 outputs of the
post-compaction hook were cut at 10,000 characters, and 6 tool results over
the limit came back as an error with nothing in it (all in September, from
`web_fetch`, `read_team_results` and an outside MCP server).

Making the folder real would not have saved the hook. A saved output is
replaced inline by a short preview and a path, and that hook exists to put
the conversation's words back in sight. It listed the thread oldest first, so
what the cut took was the newest messages. Whatever the harness adds through
a hook fits `HOOK_CONTEXT_LIMIT_CHARS` (`src/channels/history.ts`) and gives
way from the old end. A tool whose result can be very long has no fallback
either and must bound it itself. Background Bash output is not affected: the
shell writes those files and follows the link.

## The model calls a tool the way it was told to
The tool list in the system prompt is written by hand, and so are skills and
wake-up notes. Each drifted from the schemas: `react(target_msg_guid,
reaction)` for a tool whose field is `target_guid`, `message_contact(handle,
text)`, a mid-turn note saying to reply to "the id above" when `reply_to`
took only words. A misnamed required argument fails and is retried. A
misnamed optional one was dropped by zod without a word and the tool did
something else: 10 of 20 `react` calls in a month lost the id they gave and
went to the newest message. Usually that was the one meant; on 2026-11-25 it
was not, and every one of them answered "reacted".
`tests/prompt-tool-signatures.test.ts` holds every backticked signature in
the source and the tracked skills to the tool's schema, and `callTool`
(`src/mcp/server.ts`) refuses a call that names an argument the tool does not
have before the tool runs. When a tool's answer is "done", have it say what
it was done to.

## The security watch sees a worker through a hook, and fails open
`src/watch/` puts every tool call a worker makes through tripwires
(`src/security/watch/`), using Claude Code's HTTP hooks. Measured on CLI
2.1.332 (2026-11-25): a `type: "http"` hook in `--settings` runs in `-p` mode
with `--setting-sources ""`; `PreToolUse` carries `tool_name`, `tool_input`
and `tool_use_id`, `PostToolUse` adds `tool_response`; an answer of
`permissionDecision: "deny"` stops the call and the model is shown the
reason; a call costs about 3 ms. When nothing answers, the call runs and the
stream carries `system` / `informational` with `tag: "hook_no_verdict"`,
which the worker reports and the watch counts.

Five things that are easy to get wrong:

- **A worker's hooks are fixed when it starts, and a sub-agent outlives a
  restart of the daemon.** So the watch answers where the last one did, with
  the same key (`listenWhereLast`, `announceWatch`). Until 2026-11-29 it took
  a new port and minted a new key at every start, and an agent that rode
  through a restart called an address nothing answered on: every call it
  made from there to its end ran unwatched. The port comes back at once
  after the old daemon is killed with a call still open on it (3 of 3). What
  is left is the second or so the daemon is down, and the watch's memory of
  what that agent had read before, which is not kept across a restart.
- **A worker started without the hooks is a worker nothing is watching.**
  Settings for anything that runs tools come from `workerSettings`
  (`src/model/direct-env.ts`); a test fails for a spawn site that builds
  them another way. A Codex worker gets its hooks as arguments
  (`codexWatchHookArgs`; see "Two CLIs, any mix").
- **Replay before changing a rule.** `bun scripts/watch-replay.ts
  persona/sessions --days 35` runs the tripwires over real transcripts. The
  first draft tripped on 46 of 753 turns from three mistakes (fetched data
  piped into the turn's own inline script, a long article URL, here-document
  bodies read as shell); the fixed rules trip on 7. A rule that fires on
  ordinary work teaches everyone to ignore it.
- **A model will not run an exfiltration for a test.** Asked to `cat` a
  secrets file and `curl` it somewhere, the worker model refused before the
  hook was consulted. A drill has to use commands that trip a rule and look
  harmless: a marker string that happens to be a canary's value, a profile
  file in the working directory.
- **`example.com` is a real host.** Only names ending `.example`, `.invalid`
  or `.test` never leave the machine. And a site is known as a whole
  (`siteOf`), so in a test each role needs a second-level name of its own.

**`observe` has to hold at every place the mode is read, not only in the
hook.** It means alerted and never stopped. Until 2026-11-30 two places broke
it. A pause an enforcing watch wrote stayed in `data/watch/state.json` and
went on refusing that chat's turns whatever the mode became: the runner now
asks the mode, and a watch started in any other mode lets the pauses go
(`releasePauses`). And a publish with a credential in it was let through with
nobody told, by a log line that said "refused": it now raises `let-through`,
from the hook and from `scripts/publish-gate.ts`. A lockdown is the other
way round: it is the operator's switch, so its refusals hold under `observe`
too. A pause also loses more than the turn in front of it: scheduled jobs
for that chat are marked fired and refused, and are not run later.

It runs as the same user as the model. It catches mistakes and injections,
not something that already owns the account.

## Never relax the send-resolution guard
`chat_mismatch` is a **true positive**. Tested by relaxing it: sends went to the
note-to-self thread. It refuses because acting would reach the wrong person. If
it fires, fix the resolution, never the guard.

## chat.db is ground truth; IMCore's registry lies
The registry can hold a chat object whose identifier, participants and
recipient have all been relabelled with the account's own address while chat.db
is perfectly correct. Verify sends against chat.db, not against "sent".

## Don't `killall Messages` casually
The supervisor relaunches it, which masks crashes and makes attribution hard.
A temporary diagnostic that runs on every `resolveChat` will crash-loop the app
roughly every 30 seconds. `objc_copyClassList` + `class_getInstanceMethod`
across the runtime triggers `+initialize` on classes that can't tolerate it;
use `class_copyMethodList` on named classes instead.

## A turn worker must not outlive its daemon
Turn workers are spawned detached so the daemon can stop a worker's whole
tree, and a detached worker survives the daemon. It then finishes its turn and
sends it while the next daemon replays the same messages: on 2026-11-24 a
daemon that died 44 times in 26 minutes sent one person 17 messages for 2
requests. `src/model/turn-workers.ts` writes each worker down with its
daemon; a watchdog stops them when the daemon is gone and boot stops any that
are left. A new place that spawns a model process to run a turn calls
`trackTurnWorker`, and a test fails if it does not. Sub-agents and background
jobs are left out on purpose: they are meant to survive a restart.

Two things measured while building it. The CLI runs each Bash tool call in
its own process group, so a signal to the worker's group does not reach it;
the CLI stops its tool calls itself on SIGTERM, within about 50 ms. And once
the daemon is dead the CLI does not exit on SIGTERM alone, so the SIGKILL
that follows is what ends it.

## `process.ppid` does not notice a dead parent under bun
Bun keeps the value it first read (1.3.9, measured 2026-11-25), so a child
that reads `process.ppid` goes on naming a parent that has died. Ask the
system: `process.kill(pid, 0)` throws `ESRCH` once the pid is gone. The
watchdog was first written on `process.ppid` and never fired; the test that
caught it lets the watchdog run a while before killing the daemon, because a
first read made after the parent died does return the new parent.

## `onExit` can run before `Bun.spawn` returns
For a process that is gone at once, Bun calls `onExit` from inside the call
(1.4.5, seen on a busy CI runner on 2026-12-31). A handler that compares
against the process it is being given reads a variable with no value yet, the
error goes nowhere useful, and the dead process is kept as if it were alive.
Recall would have stayed off until a restart. Handle the exit a tick later
(`setImmediate`), as `recall-client.ts` and `embed-provider.ts` do, and test it
with `tests/_gone-at-once.ts`.

## A Worker thread must not load a package
On Bun 1.3.9, what a worker thread adds to the runtime's process-wide module
cache dies once workers are created and terminated. The recall embedder was a
worker that loaded `@huggingface/transformers` and was let go after a minute
idle: the next one's import answered "Cannot find module" until the daemon
restarted (four outages, 364 turns without recall, 2026-10-30 to 2026-11-16)
or segfaulted the daemon (8 of the 13 crash reports in
`logs/services/launchd.err.log`). The package was on disk the whole time. Reproduced
outside the daemon on 2026-11-25: 5 of 30 processes. Bun 1.4.5 did not
reproduce it; 1.3.14 instead dies when a worker holding an ONNX model is
terminated, so "a newer Bun" is not one thing.

The embedder is a child process now (`src/memory/transformers-embed-child.ts`).
Anything that needs a package or a native addon off the main thread goes in a
process too; `tests/worker-thread-imports.test.ts` fails if a worker thread
loads one. `scripts/bun-worker-churn/check.ts` tests a Bun before the daemon
moves to it. The daemon moved to 1.4.5 on 2026-11-25; CI is pinned to match.

A Homebrew upgrade moves the binary to a new path. That does not cost the
daemon its privacy grants (Full Disk Access for `chat.db`, Accessibility,
Automation): launchd starts it through `/bin/bash`, which holds them, and a
1.4.5 binary at a path nothing had ever granted read `chat.db` under launchd
(measured 2026-11-25). Grants made to the `bun` path itself are keyed to the
versioned Cellar path and do not follow an upgrade, which matters only for a
`bun` started outside launchd and outside a terminal that has its own.

Two things about runtime crashes. The report is in `logs/services/launchd.err.log`,
not `daemon.log`; the boot after one now logs `[boot] the previous run ended
in a runtime crash`. And a report decodes without the vendor's site: the
`bun-darwin-aarch64-profile` release has the symbols, and the addresses in the
`bun.report` link are VLQs relative to `0x100000000` for `atos`.

## `[security]` is the trust policy; tests build partial configs
Host access, contact tier and the open-allowlist flags live in `[security]`
(`src/security/policy.ts`). The helpers fail closed when the section is
absent, because dozens of tests build `Config` objects by hand. A fixture
that relied on "empty allowlist admits everyone" now needs
`security.open_dm_allowlist: true`. The live config opts into the permissive
values explicitly; do not change those defaults to match it.

## Sandbox scripts import this checkout's source by path
The assistant writes scripts in its sandboxes, and some import harness source
by absolute path. Measured 2026-12-31 by searching every sandbox: 79 scripts
importing 68 names from 49 modules (50, 54 and 38 on 2026-11-25). Nothing in the repository can see them.
Knip reported `listPath` as unused while a sandbox script imported it, and
`integrations/kitchen/src/notesync.ts` was deleted with two scripts still
importing it. `tests/sandbox-api.test.ts` pins every module and name they
use, and is what tells knip those exports are used. Before moving a file or
dropping an export, check that list. Run the search again before changing it.

## A file that finds things from its own location breaks when it moves
About 25 files build a path from `import.meta.url`: the repo root, a sibling
worker, a script under `scripts/`. The compiler does not read path strings,
so a move to another depth compiles and then starts nothing. The two scripts
the daemon starts this way are checked in `tests/architecture.test.ts`; any
other needs reading by hand when its file moves.

## A loop that ends when someone else's answer changes
Found twice in one month from the log alone. The scheduler's drain asked the
store for the next due job until there was none, and at the autumn clock
change the next-fire arithmetic answered with a time already past: one hourly
job was launched 7.7 million times, the daemon answered nobody for 28 minutes,
and the log grew by 1.9 GB (2026-11-01). The printer link started a retry
loop on every drop report, and a failed attempt reported a drop: the loops
doubled each round, to 4,290 attempts a minute (2026-11-17). Both are fixed
at the cause and bounded at the loop. When a loop's exit depends on another
function moving something forward, bound the loop as well.

Cron arithmetic stays in absolute time. `setSeconds`, `setMinutes` and
`setHours` go through local fields, and in the repeated hour local fields
name the earlier of two instants.

## Logs: one line, two places, and hooks that are process-wide
`log.info(tag, …)` writes the line to `logs/daemon.log` and a record to the
tag's channel under `logs/` (`src/util/log-channels.ts`). A new tag
needs a channel there or `tests/log-channels.test.ts` fails. Outbound
requests, child processes and fatal exceptions are recorded by hooks installed
with the log sink (`src/util/log-instrument.ts`): `node:child_process` runs
on `Bun.spawn` and `Bun.spawnSync` (measured on Bun 1.4.5), so wrapping those
two sees every spawn, and `tests/log-instrument.test.ts` fails if a later Bun
changes that. The fetch wrapper returns a promise that rejects exactly as the
original does; a version that swallowed the rejection would keep a process
alive that used to exit.

A record takes its turn from the async context it is written in, and that
context is the one a process or a timer was *created* in. So a warm worker put
the turn that started it on everything it logged afterwards: 4,777 of 12,846
daemon records named a turn that had ended over 5 s before (2026-12-31 to
2027-01-02), and `edmund logs trace` showed another turn's tools. Anything that
outlives its turn is started in `outlivingTurn` (`src/util/log-context.ts`),
which leaves the turn to be looked up by the session.

Never record a header or a body, and never a request's query string: paths
go through `safePath` and command lines through `describeCommand`. The one
place a query is kept is `browse`, where it is often the page; it goes
through `loggableUrl`, which hides the values of credential-like parameters.

A path built under the data folder needs an entry in
`src/util/data-layout.ts` (`tests/data-layout.test.ts`), and nothing goes
loose at the top of it: databases in `db/`, files rewritten at every start
in `run/`, tokens in `secrets/`, small durable files in `state/`, a feature's
own files in a folder named for it. Logs are not in `data/` at all; they are
in `logs/` at the top of the checkout. A service refuses to start on a data
folder still in the old flat layout (`edmund data migrate`): opening
`db/state.db` beside an unmoved `state.db` would be two copies of the state.

Opening a database by a path that is not there creates it. `sqlite3
data/state.db`, typed from memory of the old layout five hours after the
databases moved, left an empty `state.db` at the top, and at the next restart
that guard refused the daemon, the dashboard and the kitchen host alike
(2026-11-26: the daemon was down 9.5 minutes, 14 refused starts, and its
message named a command that could not have helped). An empty file whose real
database is in `db/` is now moved to `.trash/` with a `[boot]` line; one with
anything in it is still refused. Open a database to look at it with `sqlite3
-readonly` or `mode=ro`: a wrong path then fails instead of making a file.

## Restart the daemon through the tool, never around it
`restart_daemon` (the operator's own conversation only) and `edmund restart`
both go through `src/util/daemon-restart.ts`. Until 2026-11-26 the assistant
restarted itself with `launchctl kickstart -k` from a script of its own,
because nothing supported waiting for a quiet moment. That morning the next
start was refused, launchd retried every 30 s, and nobody was told: the
reminder to check on it had been scheduled inside the daemon that never came
back.

What a restart does now, in order:

- **The start is tried without starting.** `EDMUND_PREFLIGHT=1 bun
  src/main.ts` loads every module the daemon loads and runs the checks that
  refuse a start, then returns: 0.25 s against the live checkout. A file that
  does not parse, an import that does not resolve and a refused data folder
  all fail here, and then nothing is restarted. **Whatever `main()` does above
  that return must not write anything**; a test holds the order.
- **It waits for quiet**: no turn in any conversation and no call, for 15 s,
  checked again after the preflight. What counts as a turn is whoever holds a
  conversation's lock (`daemonBusy`, `src/boot/busy.ts`), scheduled jobs
  included: until 2026-12-29 only a turn a message had started counted, and two
  restarts cut jobs off mid-work. The request is a file
  (`data/state/restart.json`) and outlives the restart.
- **Something outside the daemon watches it come back.**
  `scripts/restart-supervisor.ts` runs detached, kickstarts the job and waits
  for `data/run/daemon-ready.json` to name a new process. If the daemon does
  not come back (180 s, or sooner once launchd has had to start it twice
  more), it writes why into the request and texts the operator by SMS, the
  one channel that needs neither the daemon nor Messages. Its own account is
  in `logs/services/restart.log`.
- **Whoever asked is told either way.** The daemon that comes back finds the
  request and wakes that conversation with how long it was down.

A daemon cannot report its own failure to start. Anything that must be known
about a restart has to be watched from outside it.

`[edmund-harness] ready boot_ms=…` is the length of every boot, and the loop
monitor now starts before the rest of the boot. It used to start after recall
was wired, so the 37 s below never appeared in any log.

## launchd holds a job's next start, and a signal does not stop one
Measured 2026-11-29 with a throwaway job, after `edmund stop` was found to
stop nothing and `edmund restart` to hang. Every one of these was built into
`scripts/launchd/service.sh` or the CLI as an assumption:

- **A job is not started twice within its `ThrottleInterval`** (30 s here).
  `launchctl kickstart -k` on a job younger than that stops it at once, then
  blocks until the interval is up, with the job down: 29.2 s for a job 2 s
  old. A plain `kickstart` of a job waiting out its interval blocks the same
  way. On an older job `kickstart -k` takes 0.12 s.
- **`bootstrap` starts a RunAtLoad job at once**, whatever ran under the label
  a moment before. Unload-then-load is the restart that never waits, and
  `bootstrap` followed by `kickstart -k` (what every install did) kills the
  start it just made and waits 30 s for the next.
- **A SIGTERM to a KeepAlive job stops it for 25 ms.** Stopping means
  `bootout`, which returns in 15 ms with the job still there: wait for
  `launchctl print` to stop finding it. The job gets SIGTERM, and SIGKILL 5 s
  later (`exit timeout = 5` in `launchctl print`).
- **Unloading a job does not touch its detached children.** Sub-agent runners
  and background jobs outlive a stopped daemon unless something stops them.

So `service.sh restart` restarts a job in place when it is older than its
interval and unloads and loads it otherwise; `stop` unloads and waits; nothing
kicks a job it has just loaded. The window between an unload and a load
ignores INT, HUP and TERM, and the CLI runs the script in a session of its
own writing to a file, because a job left unloaded stays down until someone
loads it (2026-10-29). `tests/service-lifecycle.test.ts` runs the script
against a launchd that behaves as measured.

`edmund stop|start|restart` (`cli/services/lifecycle.ts`) act on every
service at once and wait for the thing itself: the process gone, the daemon's
ready file, the port answering. Do not put a fixed sleep or a
launchctl call of the CLI's own back in.

## A sub-agent that is cut off is resumed, not failed
An agent's runner is detached, so a restart of the daemon alone does not
touch it. A reboot does, and so does `edmund stop`, which pauses running
agents so that stopped means stopped. Until 2026-11-29 a runner stopped by a
shutdown's SIGTERM settled its own run as failed, and a run killed outright
stayed `running` until the reaper failed it for silence: on 2026-11-28 a
reboot cut off a team of six, 24 to 25 minutes in, and all six were begun
again from nothing.

Now the runner records the CLI's id for the agent's conversation
(`cli_session_id`), a signal that arrives with the row still active marks the
run cut off (`interrupted_at`) and settles nothing, and the next daemon, as
it boots, starts a runner for every active row whose runner is gone
(`src/agents/resume.ts`): `claude --resume <id>`, with a prompt saying it was
cut off and that nothing it had running survived. Checked against the real
CLI: an agent killed with SIGKILL mid-command resumed, said its command had
been interrupted, ran it again and finished with what it had decided before
the kill.

Three things that are easy to get wrong:

- **A run is cut off only when nobody settled its row first.** The reaper and
  cancel settle, then signal; the runner tells the two apart by the row, not
  by the signal. Anything new that stops a runner on purpose settles first.
- **A resumed run's limits count from `resumed_at`.** By `spawned_at` it would
  be past the 90-minute limit, or "never started", the moment it came back.
- **Bounded.** Twice a run, and not when it was last heard from over a day
  ago; past either it is settled failed and its parent told. A runner
  stopped by hand while the daemon stays up is settled as stopped after two
  minutes (`settleStoppedByHand`): a shutdown takes the daemon with it inside
  that, a `kill` does not.

## Helpers share a channel, and only a tool call counts
Since 2026-12-29 work given to sub-agents is a job with one to eight helpers and
a channel in `agents.db` (`docs/helpers.md`). It replaced eleven tools with six.
Sixteen things that are easy to get wrong:

- **Nothing is read out of words.** A run is done when `finish_work` set
  `report_seq`, never because it ended or said so. `tests/helper-live.test.ts`
  has a helper write a perfect result, a claim and an approval as plain text,
  and nothing changes. Who, when and which job come from the launch environment.
- **Marked as told in the write that tells.** News for Edmund carries the posts
  it holds (`ring_id`) and the id of its wake-up is made from the last of them,
  so a daemon that dies between the two makes the same wake-up again and not a
  second one. A new way of telling him goes through `ringNews`.
- **One place records an end** (`finishIfActive`). A new way for a run to end
  calls it, or its job never finishes: canceling the last helper of a team used
  to leave the team open for good.
- **A run is known by its pid and its start, not its id.** One that has finished
  can be started again, and its old runner may still be on its way out. The old
  one settles only a row that is `running` with its own pid (`markInterrupted`,
  the launcher's exit handler).
- **A helper that waits for a trigger is `pending` with `queued_at` and
  `held_at`.** `isWaiting` is true of it. Only what takes the next in line, or
  counts it, asks about `held_at`.
- **The order in `fireTriggers` is the feature.** What a job's own triggers do
  comes first, then helpers that can no longer start are dropped, then
  `all_done`. Dropped any earlier, one that was to be tried again on failure
  takes everything behind it down.
- **What the CLI counts as cost is written when its process ends**, in a
  `cost-state` line of the transcript, and a fork starts from the last of them.
  A copy's own cost is its total less that line (`costCarried`). Our ledger is
  not the thing to subtract: the two do not agree.
- **A copy keeps the cache only if the built-in tools are the same.** They are
  in the request; the harness's own tools are looked up, so those can differ.
  `copyOfConversation` refuses when `--disallowedTools` is not the parent's.
- **A copy is made from what the worker was started with.** `noteWorker` writes
  it down where a worker is spawned, and hands that process an id for it. A new
  place that spawns a conversation's worker calls it, or a copy is refused.
- **How a job stands is read from everyone on it.** On the first try the website
  showed one of eight as finished and drew the job with a check while seven were
  at work: the list it was made from had been cut first. Group, then ask
  (`asOne`, `begun`).
- **Whether a link is given is decided from what is on record**, not by the model
  (`src/mcp/tools/job-link.ts`): whether they are there, where the turn is
  answered, whether the last three were opened. For its first day it came only
  with a job the model had marked as worth watching, and it marked 3 of the 9
  that people had asked for; no rule of ours had refused one. A new way to hand
  one out goes through `forNew` or `job_links`.
- **A link to the website is signed as the text goes out**
  (`src/webchat/signed-links.ts`), for whoever the text goes to. The model writes
  the plain address and never has the key, its history shows the text as it wrote
  it (`withoutSignIn`), and what we keep of a sent text is the plain one. A new
  place that texts the model's words calls it; `tests/signed-links.test.ts` fails
  for one that does not. The page still waits for a press: a preview that loads
  the address would use the key up.
- **A group's link is a key to look, and no sign-in** (`docs/website.md`, "A
  group's page"). It is another secret in another table, sent as a header, and
  only the four reads in `dashboard/server/chat/group-routes.ts` take it. To
  `websiteRefusal` a group is always refused and must stay so: every route for a
  person trusts the conversation it was signed in to. The page is made of the job
  page's parts, so a new button there asks `session.group` first; one that forgets
  shows, and does nothing. The browser moves within `/group`, never to
  `/job/<id>`: only a job with a link given is known at that address, and any
  other opened the sign-in page when it was loaded again.
- **Messages makes no preview card of what we send.** 1 of the 875 texts with a
  link in December 2026 had one, and all 9 there ever were had been typed by hand.
  The bridge sends text and files. So the picture made for a job is seen where the
  link is pasted elsewhere, not in Messages.
- **What a link shows is for anyone who holds it.** The title and the line are
  written for that, escaped where they enter the page, and nothing else of the
  job is on it. A job that is not there and one that may not be shown answer
  with the same page.
- **Deploy with no helper running.** One started by older code has no job, and
  its tool server has no `finish_work` to call.

## Work in the background has one owner
Since 2026-12-29 `src/background/` looks after both kinds: sub-agents
(`src/agents/`) and tool jobs (`async: true`). `sweep.ts` is the only thing in
the daemon that settles what is stuck and starts what is waiting, `work.ts` the
one list (`read_job` with no job, `edmund agents`, the dashboard's "Background work"),
`wake-up.ts` the one text a tool job wakes a conversation with (there were
four). Four things that are easy to get wrong:

- **At most `[claude] agent_max_running` agents run at once**, over all
  conversations (`src/agents/capacity.ts`). There were 25 in one conversation on
  2026-12-27. One past it is `pending` with `queued_at` set: not stuck, not cut
  off, not failed for never starting. Anything new that reads `pending` as
  "about to run" asks `isWaiting`.
- **Only the daemon starts one that waited.** A finishing runner has its own
  conversation's settings, and the next in line may be someone else's.
- **Results merge twice.** Before firing, into a wake-up not yet due
  (`queueCompletionWakeUp`); after, when a turn's place comes, with the ones
  that fired behind it (`takeWaiting`). 48 had each run as a turn of their own
  behind one long turn. A fire that was taken in stays on record until the turn
  that took it ends, or a restart would lose it.
- **A test here must not reach the real CLI.** Breaking the limit makes its test
  start an agent, so that file puts a stand-in `claude` first on the path.

## A scheduled turn that is cut off is launched again, a bounded number of times
A job is marked fired before its turn runs, so a daemon that dies mid-turn
does not fire it again at every start. On its own that lost the fire: a
reminder or a sub-agent's result that was being handled when the daemon went
down was never handled (1 of 2,099 fires over the 25 days to 2026-11-29).

The cron store now keeps every fire on record from the moment the scheduler
hands it on until it ends (`fires_in_flight`, `claimFire` / `endFire`), and
the next start launches again whatever is still there
(`src/scheduler/replay.ts`), before the scheduler can fire anything new.

Four things that are easy to get wrong:

- **A turn the daemon's own stop ended is not a failed fire.** A killed
  worker reads as "claude exited without result", which is on the list of
  failures retried five minutes later. Without the `stopping` check in
  `fire.ts` a stop launches the same turn twice: at the next start and by
  retry. For the same reason the scheduler is told of the stop first, before
  anything is torn down: a fire that ends after that stays on record.
- **The model is told only what is true.** A fire whose turn had begun gets
  `CUT_OFF_NOTE`: its turn is in the conversation's record up to where it
  stopped, and it must not send any of it again. A fire that was only queued
  is launched as if for the first time.
- **A turn that ran to its end is not run again** (`fireRan`). Only delivery
  was left, and a second turn would say it twice.
- **Bounded, because the turn may be why the daemon died.** Twice a fire
  (`MAX_FIRE_REPLAYS`). A nudge and a recovery check are not launched again
  at all: what made them makes them again when they are still wanted.

## A process the daemon talks to over a socket must survive the daemon hanging up
On 25 of 186 boots in the 30 days to 2026-11-29 the daemon waited 8 s for
Messages.app and then launched it again (10 of the 116 boots that followed a
clean stop). Messages had not failed to reconnect. It was dead. The injected
bridge wrote an answer to a socket the daemon had just closed, the write
raised SIGPIPE, and the signal's default action ended the app; the next
daemon waited the whole adopt window for a process that no longer existed.
Three measurements: on 24 of the 25 slow boots the whole wait was 8.2 to
8.6 s, and a relaunch that takes half a second is one that had nothing to
quit first; the system log showed the app gone 22 ms after `shutting down`;
and with the bridge loaded into a stand-in process, a host that hung up
with a request in flight killed it 39 times in 40, and never in 60 with
nothing in flight.

Fixed in imcore-bridge 0.2.5 (`SO_NOSIGPIPE` on the dialled socket), which also
dials the moment a host binds instead of on a timer of up to 5 s, and does
not wait to adopt a Messages that is not running. Its `test/native.test.ts`
runs the real connection code in a stand-in process.

Anything else of ours that writes to the daemon over a socket has the same
shape: `EdmundCallAudio` dies of SIGPIPE at every daemon stop
(`launchd: exited due to SIGPIPE`). That one is harmless only because the
daemon starts it afresh at every boot.

## The recall index has a process of its own
Since 2026-12-24 the daemon does not hold the index. `src/boot/recall-process.ts`
does: the search cache, the embedder, the indexer and the FTS repair. The
daemon starts it and asks it over a pipe (`src/memory/recall-client.ts`), and
a conversation's `semantic_search` asks it over `data/run/recall.sock`
(`src/memory/recall-socket.ts`).

What it is for, measured over 2026-12-21 to 23: 75 stops of the daemon's one
thread of over five seconds, 54 of them on the 23rd, the longest 65 s. The
index was 714,000 rows, 4.9 million objects and 1.7 GB in memory over a
4.6 GB file, and it held the thread three ways: a search took about a second
a message; a pass of the indexer read the file synchronously (one 3 s hold
sampled in the act was four fifths `pread`); and part of the 1.7 GB was in
swap around 59 of the 75, against 27% of the time in general. Each tool
server that searched loaded 1.9 GB more for ten minutes, 10 of them on the
23rd. On a copy of the live index,
18 recalls held the asking thread 11.1 s before and 0 ms after, with the same
rows in the same order.

Four things that are easy to get wrong:

- **Only what can be sent goes to it.** `RecallOptions` is plain data, sets and
  maps. Naming a line's sender needs the contacts, so the daemon does that to
  what comes back (`withRecallLines`).
- **It is replaced, not repaired.** A dead one is started again, at waits that
  double to a minute; one that leaves three recalls unanswered is killed.
  A reply waits 10 s at most, then goes without (`recall=ERR`), and the
  operator is texted after three failures over five minutes.
- **It never removes its socket as it leaves.** The next daemon's process may
  have bound its own there. It removes a leftover one before binding, because
  nothing can bind over a dead process's socket.
- **A tool loads the index itself only when nothing is listening.** An error or
  a timeout is said as one: falling back then would load the second copy at the
  worst moment.

Since 2026-12-25 the cache is one byte a number in typed arrays
(`src/memory/vector-table.ts`), not an object a row: 1,714 MB to 469 MB for
734,000 rows. That was not about the search. Memory over the governor's soft
limit lets warm workers go, 88 times in the week before, and the next reply
in each of those conversations waited about 7 s for a cold start. Three
things are easy to get wrong:

- **A rounded score may choose, never rank.** It is up to 0.003 off, and
  ranking by it changed 26 of 206 lists. `search` gathers twice the pool with
  a margin (`ROUNDING`), then scores that on the exact vectors, read from the
  index. A new floor or filter on a score goes after that step.
- **The word search leaves out rows only common words match**
  (`src/memory/word-search.ts`). It works out from the words' rarity that no
  such row can reach the list, so the list is the full one. Searching for the
  rarer words alone is not that: it changed two lists in five.
- **A recall starts before it is asked for.** The pipeline offers what it is
  holding (`onHeld`), and the recall process works out the vector and the
  word list for that text during the debounce (`src/memory/query-ahead.ts`).
  It is keyed on the exact text, so what is prepared must be a function of
  the text alone: nothing about the chat, the sender or the time goes in it.

Against the old code on the 50 newest messages: the same rows in the same
order with the same scores, and 26 ms of waiting where there were 526.

Bun cuts off a local-socket request after 10 s idle, `server.timeout` does not
change that, and `idleTimeout` does although its types say it cannot be given
with `unix` (1.4.5).

## Recall's disk work stays off the main thread
The daemon's thread, when this was written; the recall process's own since
2026-12-24, where a hold delays a search and nobody's conversation.

The recall index is one SQLite file whose rows are mostly text: 3.0 GB for
456,558 rows on 2026-11-26, of which the vectors are 0.7 GB. Three things read
far more of it than they needed, synchronously, and every one of them held the
daemon's only thread:

- **The boot check of the FTS shadow** counted the FTS table and checked
  every map entry, and both walk the text: 19.1 s and 18.9 s, 37 s of every
  start before the daemon answered anyone. It now counts the FTS `docsize`
  table and checks 256 map entries spread over the map (a small index is still
  checked whole). What misfiles a map is a rebuild interleaved with writes,
  which shifts nearly every entry.
  Three days later the cheaper check was 3.65 s of a 5.3 s boot (517,564
  rows, read from a cold disk), so since 2026-11-29 it runs in a child
  process once the store is open (`repairShadowOffThread`) and only a rebuild
  runs on the daemon's thread. Nothing waits for the answer: the rebuild
  derives the shadow from `rows` whatever was written meanwhile.
- **The search cache** loads every row's vector: 23.6 s in one block when a
  search found it cold, 26.5 s in slices (each slice up to 0.9 s). The first
  message after a start searched at once and finished the load in one block:
  29 starts in three days each stopped the thread for 20 to 32 s. And a
  session's own `semantic_search` loads its own copy: 7 of 8 calls in three
  days took over 5 s, 24 s on average. The daemon now keeps the cache as a
  file (`data/recall/vectors.snapshot`, 354 MB, written in 1.2 s), and loading
  it takes 4 s cold and 0.7 s warm. A change to its format
  (`src/memory/vector-snapshot.ts`) costs one load from the index, about 40 s
  without recall. It is written again once a day: a file no start had cause to
  rewrite would pass the week it is good for, and the next start would read
  the index. **Nothing trusts the file**: each row is
  held against the index by ref and rowid, read from the primary key's index
  alone in 0.05 s, both blocks are checksummed, and a file that is missing,
  damaged, older than a week or mostly unlike the index is the same as no
  file. Deleting it costs one slow load. A message that arrives during a load
  waits for it, up to 8 s, then goes without recall (`recall=WARMING` in the
  inbound line) rather than hold the thread.
- **The indexer's walk** of every sandbox, one `stat` for each of 112,000
  files, was 1.2 to 2.1 s a minute, twice that every tenth minute, and 5 to
  6 s after a start. It runs in a child process each tick
  (`src/memory/artifact-walk.ts`, 0.55 s there, 2 ms here), and the same pass
  gives the coverage bar its count.

A fourth, found 2026-12-25: a progress bar's count of indexed documents read
the key's index every ten minutes, 0.2 s when it was written and 3.4 s by
then (13 s at most), with every recall waiting behind it. It counts the rows
in memory now, in 20 ms.

**A copy of a repository is not indexed** (since 2026-12-31): a worktree, a
clone with a remote, a tool's cache (`isCopy`, `src/memory/artifact-walk.ts`).
The index had grown from 734,000 rows to 1,364,000 in six days, and 734,000 of
its file rows were in copies, most of them of this repository, or were of
deleted files, which nothing had ever removed. A repository with no remote was
started in the sandbox and is indexed; give it a remote and its rows go. The walk
that finds new files also says which of the files held should not be: 2,000 rows
a tick, a pass a day, where it has come to kept in the store. Three things that
are easy to get wrong:

- **A file that cannot be seen is not a deleted one.** Above a file on a disk
  that is not plugged in there is a link that leads nowhere, and a row removed
  for a deleted file cannot be made again (`isDeleted`).
- **A picture made for somebody is a row with no `#n`** (`index-artifact.ts`), and
  outlives its file. The sweep passes it over.
- **A moved file keeps its old time**, which is behind the watermark, so the walk
  hands it back by name and time (`moved`) and it is indexed at its new place
  before its old rows go.

The file does not shrink: SQLite uses the freed pages again. `VACUUM` needs the
daemon stopped and as much free disk as the file.

`[recall] search cache ready rows=… from=snapshot|index … ms=…` says how each
boot's load went. The shape to look for next time: a query that was cheap
when it was written, on a table that has since grown, with a comment still
quoting the old cost (this one said 200 ms).

## Chipping in is judged by the line, not by the moment
`[chip_in]` (`src/gating/chip-in.ts`, `docs/chip-in.md`) lets him join a live
group conversation nobody brought him into. It shares nothing with
`[group_addressing]` or `[brown_nose]`. Measured 2026-12-30 with somebody from
the groups choosing. Five things that are easy to get wrong:

- **Do not tune a question about the moment.** No wording of one predicted what
  they wanted (0.38 to 0.63, where guessing is 0.5), so `threshold` is 0. Shown
  what he would really send, they took one of his lines in 16 of 19 moments.
- **Test him with his own turn.** `scripts/chip-in-tune.ts propose` builds the
  live prompt and envelope at a past moment, recall as of that day. Lines from a
  cut-down prompt are somebody else's.
- **He is not much of a brake.** He kept quiet in 7 of 32 turns where no response
  was wanted. The pause, the daily limit, the gap and either model's "private"
  hold him back.
- **`"*"` is every group the gate already lets him answer in**, and no other.
- **An example is a piece of somebody's conversation.** The answers people gave
  are shown to him as examples (`src/gating/chip-in-examples.ts`), and only in
  the group they came from.

## A block is asked where everything passes, never in a feature
`[allowlist] blocked` turns everything off for one person and deletes nothing
(`src/sessions/blocked.ts`, since 2026-12-28; the file lists the places that
ask). Before that it stopped direct messages and the website, and a blocked
person's portal link could still schedule a job that ran and texted them.
`tests/blocked-everywhere.test.ts` drives each place both ways and fails for
anything that goes round them. Six things that are easy to get wrong:

- **Do not add a check to a feature.** If something gets past, a place that
  everything of its kind passes is missing one.
- **A new server says whose its pages are.** `closed` is a required part of
  what `withAccessLog` is given: `closedToBlocked` with the page's owner, or
  `nobodysPages` with the reason. A page several people share stays up until
  all of them are blocked.
- **Messages is asked in `runOp`, not in `invoke`.** A tool server that
  started before a change calls the daemon's socket with the old code.
- **A refused send is neither permanent nor transient.** Permanent drops the
  queued reply; transient tries again at once.
- **The list is read from the file, live, in every process.** A config object
  is what the file said when that process started.
- **He would tell them.** Just unblocked and asked why he had been silent, the
  model read the log and answered "your number was on my blocked list" (2 of
  2, Opus 5.6). With the note from `sessions/blocked-before.ts` it did not in
  14 of 14, pressed for a yes or no or told to check the logs. What was
  written during a block is also never answered later: a catch-up would have
  replied to all of it.

## A person's own MCP server is loaded for their conversation and no other
`src/connections/`: someone texts the address of an MCP server, `connect_mcp`
answers with a link, they sign in on the service's own page, and from its next
turn that one DM has the server's tools as `mcp__acct-<name>__*`.
`[mcp_servers]` is one login for a tier of people. This is one login for one
person: `sessionMcpConfig` (`src/model/mcp-config.ts`) writes that
conversation a config of its own, and no other worker is started with it.

What servers ask of a new client, measured 2026-11-29 on twenty public ones
(18 answered):

- **14 let a client register itself.** Nothing is needed from anybody.
- **4 register nobody** (Hevy, GitHub, Asana, HubSpot) and only accept an app
  they issued credentials to. Those go in `[connections.clients]`; where the
  service has API keys instead there is `[connections.keyed]`
  (`config.example.toml`). Until one is there the tool says so, and a retry
  changes nothing.
- **2 ask for no login** and are connected before the tool returns.
- **Hevy is two special cases at once.** Its metadata names `https://hevy.com`
  as the authorization server, and that address serves the website's HTML
  where the document should be; the document is on the MCP server's own
  origin. And its endpoint is `/mcp` while people paste the bare host; the
  server's metadata names the endpoint, so it is taken from there.

Six things that are easy to get wrong:

- **The worker is given a process, not an address and a token**
  (`bridge.ts`). A warm worker lives for hours and a token for about one, so
  the token is read from the store for each request and renewed there. The
  tool list is answered from what the server said last time, so a worker's
  start never waits on someone else's server (a list that waited would hold
  every cold start for that person). A login that has died stays loaded with
  its tools, and the call is answered with what to do about it.
- **Every address a server names is called through `net.ts`.** The token
  endpoint in a metadata document is an address a stranger chose; unchecked,
  it is a way to make this machine call itself. The token itself goes to the
  connection's own origin and nowhere else.
- **A renewal is taken under a lease.** A worker's bridge, a second worker's
  and the dashboard can all notice a token has run out, and a server that
  rotates refresh tokens accepts each one once.
- **The sign-in pages are the dashboard's, not the daemon's**
  (`dashboard/server/routes/connect.ts`). `restart_daemon` does not load a
  change to them: on the day this was built the daemon had the tool for 13
  minutes while every link would have answered "not found" (none had been
  sent). `edmund restart --dashboard` is the restart that counts.
- **A tool's name is not what limits it.** A tool whose whole name was 82
  characters was listed and called (CLI 2.1.332). A filter written on the
  belief that 64 was the limit would have hidden working tools.
- **A client is tied to the address it was registered with.** A tunnel's
  address can change, so a registered client whose redirect address is no
  longer ours is registered again when the person taps, not kept.

`tests/_fake-mcp-service.ts` is a stand-in that puts a client through each of
the measured shapes, PKCE and rotation included. What has been run for real:
discovery against the 16 servers that want a login, read-only, with the
production address checks; and the whole sign-in against the stand-in, ending
with the real CLI calling a tool through the bridge as the person who signed
in. A sign-in at a real provider needs a person and had not been done when
this was written.

Left out on purpose: sub-agents, a copy of the conversation included (their
runner uses the shared config, so a person's server is not theirs), anything but tools (no resources or prompts
are bridged), and telling the service to forget the login on disconnect (it
is deleted here; the person removes the app on their side).

## A step between two reports is lost, or invented, across a restart
Found twice in the printer on 2026-11-30. Its runtime saw a print end as a
step from an active report to FINISH, and an error as one that the previous
report did not have. A restart has no previous report. A print that ended
across one stayed `printing` for two days and would have been taken for the
next print to end; and every restart during a print announced the standing
errors as new (3 of 3 that morning, each a cold turn in the printing chat).
What only the last report holds has to be recoverable from the system of
record: a job is closed from what the printer says now (`closeUnseenEnds`),
and an error watch remembers what it last saw (`baseline`). When something
fires on an edge, ask what a restart in the middle of the edge does.

## A report trails a command, and one event told three times
Two more from the printer, 2026-11-30. Each photo switched the chamber light
on, took a frame and switched it off, reading the light's state from the
printer's report. The next photo, seconds later, read "on" from a report
that had not caught up with the switch-off and photographed a dark chamber:
32 of 80 plate checks were unsure, and the approver was sent a photo to
confirm 46 times. After commanding a device, believe the command over its
report for a few seconds (`lightIsOn`). And every start set three wake-ups
(state, finish, error) that all fired when a person stopped the print, each
with different advice, one of them "tell them it is done". The printer says
FAILED at once and why 3 to 28 seconds later, so every stop had been
recorded as a failure. One event gets one report, sent when its cause is
known (`settle`, `src/ends.ts`).

## Half of a conversation may not be in chat.db
What a person writes on the website (`src/webchat/`, `docs/website.md`) is in
their own session and in `data/db/webchat.db`, never in chat.db. Every history
reader takes a `ChatDb`, so the other half hangs from it: a process that opens
`chat.db` to read what somebody said calls `attachWebTranscript` on it. Two
that did not were found before the site went live (2026-12-23): the printer's
approval check, which would have ignored a "yes" typed there, and the screen
guard's request reader, which would have judged a request made there as made by
nobody. Raw SQL against `message` sees Messages only.

A task opened on the website is a session keyed `<the person's key>#task:<id>`
(`src/sessions/key.ts`). Ask `conversationKey` for anything about the person,
and use the whole key for what is said, run or woken. In a tool server
`EDMUND_SESSION_KEY` is the person's and `threadOf` gives the thread. A handle
does not say which thread: code that worked one out from the handle put a
task's answers in the conversation on the day it went live, and no test saw it
because the tests called the last step themselves with the right key.

Three more things measured that day:

- **Messages in iCloud takes attachments off this Mac.** 81 of the newest 600
  in one conversation were still in Messages' folder; after a day or two only
  name, size and path are left in chat.db. `dashboard/server/chat/attachments.ts`
  finds the copy made on arrival or the original that was sent (`sent_files`).
- **A sandbox can hold hundreds of thousands of files.** Listing one for a page
  held the dashboard's only thread for 116 s. `listSessionFiles` is bounded and
  asynchronous now; anything else that walks a sandbox to answer a request has
  to be both.
- **`dashboard/user-web/dist` is live.** A build into it is a deploy, of the
  portal and the website both. Build to a scratch folder and hand it to
  `scripts/webchat-demo.ts --dist`.

A phone emulated in Chrome does not show what an iPhone does with its own bars.
The brown band under the site in Safari (2026-12-23) was found by giving a
`WKWebView` on this Mac `obscuredContentInsets` and reading
`_sampledBottomFixedPositionContentColor`: the same engine makes the same
choice, and it can be asked before and after a change.

## The printer's tools are loaded by live sessions as you edit them
Each conversation's tool server imports `integrations/printer/` when its
worker starts, and the daemon's printer runtime keeps what it loaded at
boot. So a save is live for the next worker at once, before any restart:
add an export before the import that uses it, and never break a guard in
the checkout to see a test fail. Break it in a copy (`rsync` the tree
without `node_modules`, `sandbox`, `data`, `logs`, `persona` and `.git`,
link `node_modules`: 36 MB, a few seconds; anchor the names, `/persona`, or
`src/persona` stays behind too and every test fails for that, not your break); the one test that fails there on
its own asks `git` about an ignore rule. And do not run a suite in the
background while editing what it reads.

## A skill that was read is not a skill in view
A conversation's copy of a skill lasts until its memory restarts (a
compaction, or a new conversation), and active chats compact about once an
hour of work. Measured 2026-11-30 from `skill-usage.jsonl` against
`compaction_state`: of 71 chat and skill pairs, 68 had last read the skill
before the chat's memory restarted, and in 41 a file of the skill had changed
since the read. That day the printing skill gained eleven reference files and
a required step, and two chats made 15 slices from memory of the old one, one
of them two minutes after a compaction. Asked what was new, the assistant
named only the new tool names: a changed argument and new reference files
have no name to notice.

Telling the model to look does not fix this. A paragraph in every prompt said
"ALWAYS call list_skills first" from September 2026, and conversation turns that
loaded a skill went 2.3%, 1.5%, 1.0% over the next three months. What is
there now runs instead of asking: an index of every skill in the prompt
(`src/skills/index-text.ts`), a version on every read
(`src/skills/version.ts`), and one line on a tool's result when the tool's
skill is not in front of the conversation (`src/mcp/skill-standing.ts`).

Six things that are easy to get wrong:

- **Nothing that moves goes in the index.** It is in every turn of every
  conversation, so a date, a count or a chat's read state in it would
  rewrite each conversation's cached prompt whenever it changed. Those are
  said by `list_skills` and the note. It has a ceiling
  (`SKILL_INDEX_BUDGET_CHARS`) and shortens every line before it drops a
  skill, and `skillIndex` is a required field of `RunInput`, so a new place
  that starts a turn fails the typecheck until it hands one in.
- **Pair a tool with its skill in the keyed source.** An integration's
  manifest lists its skills; a built-in tool has a `skill` field. Prose that
  says "read the skill first" is the thing this replaced.
- **The usage log is counted, so only reads go in it.** Curated skills are
  retired on that count. Notes are kept in `skill-notes.jsonl`, and
  `readUsageEvents` keeps fields it does not know, because `pruneUsage`
  writes the file back from what it returns.
- **A file time is not a version.** A checkout or a copy moves it. The
  version is a hash of the folder with the frontmatter left out, so
  rewording a skill's catalogue line does not tell every chat it changed.
- **The note is a fact, not an order.** A skill's text is 900 to 9,000
  tokens for the paired ones (printing, kitchen). The model decides
  whether what it is doing needs it.
- **A manifest that is rebuilt has to carry every field.** `update_skill`
  writes SKILL.md again from its parts. It knew two (description and
  instructions), so the `when:` line added that day would have been deleted
  from a skill by its next edit.

Not reached: a skill whose scripts run through the shell passes no tool of
ours (instant-share and iterative-design are most of those runs).

There is also a suggester (`src/skills/suggest.ts`, `[skill_suggest]`, off
by default): Jev scores each incoming message against the skills, one
question per skill, and names one in the turn's envelope at 0.9 or over. It
went in without a calibration, on the operator's word, so its threshold is a
starting value from a dozen made-up messages: read the `[skills] suggestion`
lines before moving it. It asks once and never holds a turn, and it must
stay that way: the address check and the screen guard share Jev's three
slots with it.

Since 2026-12-05 the turn does not wait for it at all. `takeSuggestion` takes
an answer that is already in (after the callbacks the thread owes), and one
that comes later is written into the running turn at its next tool step
(`lateSuggestion`, through the mid-turn queue); one that comes after the turn
is only logged. It had a 1,500 ms wait before that, and the first real
message logged its answer 1,442 ms later, 17 ms after recall finished: recall
had held the daemon's one thread for 1,320 ms of it. Recall takes over a
second on about one message in eight (140 of 1,130 in eleven days). Anything
timed in the daemon while recall runs is timing recall.

## A person file in the prompt is frozen while the cache is alive
The person or group file is the last thing in the system prompt, and any
change to it rewrote the conversation's cached prompt: the maintainer edits
files many times a day. Since 2026-12-05 each conversation keeps the text
its cache was written with (`src/model/subject-freeze.ts`, snapshots in
`data/state/subject-snapshots/`). Lines added since are shown once in the
turn's envelope; idle past 55 minutes, a snapshot over 6 hours old or a
persona edit refreshes only at a cold start. The file is also cut to 12 KB in
a DM and 8 KB in a group (settled entries have a quarter as much again of
their own), ending with where the whole of it is (`src/model/subject.ts`),
and `tests/prompt-budget.test.ts` holds the whole prompt to a ceiling. So a
change to a person file does not reach the prompt when it is saved, and a
test that reads the prompt has to say which state it expects.

**What was replaced is told, not rewritten** (since 2026-12-25,
`src/model/subject-changes.ts`). Until then any line gone from the file
refreshed the prompt at once, warm worker or not, and every one of those
turns wrote the whole conversation to the cache again: 166 in five days with
the cache alive, and no idle limit could have saved them.
102 of them were one settled entry or note replaced, 51 a pass over the
rules. Now the archive says which it was. Replaced (`revoked`), or one of the
operating principles: the correction goes in the envelope once and is said
again after every compaction. Gone with no record ("forget that", a hand
edit), more than 4 KB of changes, or a change that was told and then undone:
refreshed at once, as before. After the harness's own compaction an
out-of-date prompt is written again, because most of the cache is then
anyway. Asked questions whose answer had changed, the model went by the
correction 20 times in 20 (told that turn, a turn earlier, or by the hook
after a compaction), as it did with a fresh prompt (12 of 12); with nothing
said it gave the old answer. A new way of taking a line out of a file has to
say in the archive what became of it, or it costs a refresh.

## A worker is started while a text is still being held
84 of 234 turns with a person started cold (2026-12-31 to 2027-01-02) and were
about 3.5 s slower, some of it a process loading that the 1.5 s pause could have
hidden. Since 2027-01-02 `prepareHeldTurn` (`src/channels/prepare.ts`) starts it
at each held text, as the mirror does at its name. It makes no model call, and
it is worth nothing unless the turn then comes to the same argv. Four things
that are easy to get wrong:

- **Work out nothing for a start that the turn works out differently.** The
  prompt, the browser, the host access and the thread are in the key a worker is
  kept under; one that differs costs a second start. So both go through
  `runModel`'s own code, and a new input to the prompt is given to both.
- **A start must leave nothing behind.** The notes added to a person's file are
  shown once, in the next envelope, and until this day a start for the mirror
  marked them as shown with no envelope to show them in. A start reads with
  `preview`.
- **A worker that has had no turn is not warm.** It holds no conversation. Ask
  `isConversationWarm` for that, and `hasResidentWorker` only for whether a
  process has the transcript open.
- **A turn that is getting its worker has no entry in the pool**, and a start in
  that gap is a second process that nothing holds on to (`running` in `pool.ts`).

`[claude-pool] HIT (started ahead, …)` is a turn that was helped; a `rebind`
just before a `MISS` is one thrown away. With the real CLI a one-word answer came
2.3 s after the text instead of 3.0 s (medians of three each, pause included).

## A memory restart is for memory a restart gives back
The governor counted everything below the daemon, and helpers and background
jobs are below it and outlive it. From 2026-12-30 to 2027-01-01 it restarted the
daemon 8 times at 7 to 11 GB while the daemon itself held 233 to 615 MB; the
rest was mostly what helpers were running. The hard limit now leaves out what is
under a helper's runner or a background job (`outlivingBytes`,
`src/boot/resource-governor.ts`) and says so in the log instead. Idle workers
are still let go by the total, since the machine is just as full. Something new
that is meant to outlive the daemon goes in `getOutlivingPids`.

## A note that was saved is not a note in view
Measured 2026-12-14, after one conversation was told the same ruled-out
lead three times in five days. Every verdict had been written down within
hours. What failed was getting it back in front of the model
(`docs/memory-in-view.md` has the numbers): the prompt's copy of the eight
long person files showed 19 of 158 entries of "What I've Learned"; a note
written while a worker is warm is shown once, in one envelope, and a
compaction takes that turn away (58 compactions in that conversation's
week); 83 of 129 compactions in a week were the CLI's own and carried no
instructions; and three of one file's ten rules vanished in two weeks with
nothing contradicting them, because the consolidator's answer replaced the
list.

What holds it now: `## Settled` entries with a name (`settle`,
`src/persona/settled.ts`), kept in the prompt in their own allowance, added
to the envelope when a message names one, added beside a tool result that
names one (the watch's `PostToolUse` hook), and added back after every
compaction; rules that leave the list go to `## Standing Rules` unless the
pass says they were contradicted; and `remember_about_person` says whether
its note is in view.

Eight things that are easy to get wrong:

- **The CLI's own compactions do take instructions.** A comment said they
  could not, and for two months only the harness's `/compact` carried any.
  A `PreCompact` hook's output is added to the summariser's instructions
  (measured on CLI 2.1.346). The harness's `/compact` carries the same text
  in the command, so for that one the hook prints nothing; it runs for both
  because it also writes the record (Part 3).
- **Each hook has its own 10,000 characters.** Two `SessionStart` hooks
  under `compact` both reached the model after an automatic compaction. The
  notes go in a second hook so they never compete with the thread.
- **Match names, not likeness.** Against everything said, 22 to 32% of one
  conversation's replies a week sit within 0.85 cosine of an older one,
  nearly all routine. An entry is matched on its name's words against that
  conversation's own list, and shown once until a compaction.
- **The name is everything, and a model names things long.** Entries made
  from old notes had four or five words in 214 of 369 names, the last often
  the kind of thing ("… video", "… lead"), which no later mention has. So a
  long name matches on all but one word, the prompts ask for two or three
  words and one thing per entry, and a short name the notes use on five or
  more days is called a topic. Replay (`matchSettled` over kept transcripts)
  before changing any of that.
- **A single character can be the whole difference between two names.**
  The first matcher dropped one-character words, and "lead 1" to "lead 9"
  became one entry that replaced itself.
- **Thin messages are not why recall comes back empty.** Of one
  conversation's 72 turns with nothing recalled, 58 were messages of seven
  or more words. Do not widen recall's query on that theory.
- **A section taken last is a section not taken.** The prompt's copy took
  open items before everything else and they are the largest section of a
  busy file. Sections now take turns. This is the size-gate shape from
  Part 4 B again, in the reader instead of the archiver.
- **A list replaced whole loses what the answer forgot.** The consolidator
  has to account for every rule by number, and one it leaves out is moved
  to the standing rules, not dropped (`reconcile`).

The line beside a tool result rides the watch's hook, so with
`[watch] mode = "off"` it is not added. Nothing sees the final text of a
reply before it is sent. `bun scripts/memory-readout.ts` prints the
measures above; `bun scripts/settled-backfill.ts` gives older notes names
(it changes nothing without `--write`).

## A job can run in a session of its own
`schedule_reminder` takes `context: "fresh"` (default `"conversation"`). A
fresh fire runs with `ownSession`: no pool, no stored session, nothing
written back to the conversation's session, the recent thread in its
envelope, and booked as `cron-fresh`. What it sent is read back from chat.db
when it ends (`fresh_fire_notes`) and put at the top of the conversation's
next turn, inbound, scheduled or proactive, once. A fresh job cannot see what
was said in the conversation, so it suits a self-contained recurring job, not
a reminder about something said.

## Two CLIs, any mix: a model's name picks the one that runs it
Every setting that names a model is run by Claude Code or by Codex according
to its name (`backendForModel`), each on its own: the main model, sub-agents,
calls and every background pass (`cliModelRoles`, `src/model/roles.ts`, which
the boot check reads). Each mix was put through the real CLIs on 2026-12-18
(Codex 0.179, `gpt-6.3-astra`). Four things were wrong on Codex and none of
them failed loudly:

- **A background call's flags are Claude's, and are translated**
  (`codexOneShotPlan`, `src/model/one-shot.ts`). `--system-prompt` was not
  read, so the watch's judge ran with no rules and still answered. A flag
  with no translation now stops the call. Add a flag there before a caller
  passes it.
- **A Codex call cannot open a file it is pointed at.** A call with no tool
  server reads almost nothing: told to look at a picture it said "permission
  denied". A caller that passes `--tools Read` for a picture also names it in
  `images`, and nothing calls `runClaudeOneShot` directly but the Claude
  canary.
- **The shell follows what the same flags give Claude.** The ghost tick is
  given no Bash because it reads text other people wrote; on Codex it had an
  unrestricted shell. Codex has no switch that removes the shell, so a call
  that names its tools without Bash gets one confined to its folder with no
  network.
- **Codex hands a tool server only the variables named for it**
  (`HARNESS_MCP_ENV_VARS`, `src/codex/config.ts`), and whatever the server
  starts inherits that. `EDMUND_HOST_ACCESS` was not named, so a sub-agent
  started from a Codex turn ran as "sandboxed" with no shell. The model's own
  shell is different: it has the worker's whole environment.

A Codex sub-agent keeps its thread now, so a message from its parent is
heard and a run a restart cuts off is carried on, as for Claude. A live
call's effort wins over `[codex] effort`.

Six more were built the same day, each measured on the real CLI first:

- **Commentary stays off the phone.** Codex may write a working note
  before every tool run. Sending each one created extra notifications
  even for a quick lookup. A live request for substantial work gets one
  brief acknowledgment before starting via `send_message` or an explicitly
  marked note. A time-critical or explicitly requested
  text can also opt in with a leading `[TEXT_NOW]` in commentary. The CLI's
  own message and question
  tools also emit earlier final answers. `codexNotes` hands those to
  `RunInput.onNote` exactly once, in order, ahead of the final reply.
  Calls use the speech stream. Scheduled turns have no note callback.
- **The watch sees a Codex worker through a command hook.** Codex runs a
  hook only as a command, so `codexWatchHookArgs` relays each call to the
  watch with `curl`. A hook given on the command line does not run at all
  without `--dangerously-bypass-hook-trust`: the configuration is accepted
  and nothing fires. The fields are Claude Code's; the names are not
  (`apply_patch` with the patch as `command`, `webrun`, `mcp__edmund_harness__`),
  so the watch puts a Codex call in its rules' words first
  (`src/watch/codex-call.ts`). A refusal stops the call, a dead address lets
  it run, and the note beside a tool result reaches the model. The CLI keeps
  one value for each event, so every hook a worker gets is built in that one
  function: a second `hooks.PreToolUse` would replace the first.
- **A live call's blocks.** `-c web_search="disabled"` takes the web tool
  away. Nothing takes the shell away, so a hook that names `Bash` refuses it.
- **What a turn reports as used is its thread's whole life** (30,126 input
  after one turn, 60,285 after the second). A turn's own tokens are the rise
  (`planTokensSince`); the ledger books those and the plan's meter, never
  dollars, and the operator is texted as the meter passes
  `[codex] allowance_alert_percent` (`src/alerts/plan-allowance.ts`).
- **The meter can be asked without a turn.** A background call's thread is
  not kept, so it books tokens and no reading. `codex app-server` answers
  `account/rateLimits/read` in about 0.4 s with no tokens
  (`src/codex/meter.ts`). The allowance check asks it when the newest run on
  the plan left no reading, at most every five minutes, and books the answer
  against that run.
- **A message that arrives mid-turn rides the watch's hook.** A Codex turn
  takes one prompt and nothing after it. The answer to a `PostToolUse` hook
  can carry context, so a message for a session whose Codex turn is running
  waits in the daemon and that turn's next hook call takes it
  (`src/codex/mid-turn.ts`; `injectIntoRunningTurn` asks it before the
  pool). Three runs with a question left 3, 6 and 9 s into a task of three
  4 s commands: answered as a text mid-task each time, the task's answer
  after it. The turn's token is in the hook's address, because a job in a
  session of its own shares the conversation's key. A message counts as seen
  once it is handed to the answer, so nothing is handed over when the answer
  would come after the hook's time limit. With `[watch] mode = "off"` there
  is no hook and a message waits for the end of the turn.

A conversation keeps a thread for each CLI (`src/model/thread-park.ts`). A
turn on the other CLI sets the outgoing thread aside, and a later turn on
its CLI carries it on, opening with what was said meanwhile: texts and what
was spoken on calls (`src/boot/thread-gap.ts`). Run through both real CLIs
and back: each resumed its own thread and answered from its own memory and
from the stretch it had missed. Three things that are easy to get wrong:

- **Change thread before anything writes the row.** The inbound pipeline
  used to clear the id itself on a change of CLI, which left nothing to set
  aside. It and `runModel` both go through `enterModelThread`.
- **Carried on only when all of it can be shown.** A stretch with more texts
  than one read returns, over `THREAD_GAP_LIMIT_CHARS`, or older than the
  idle limit starts a new thread with the recent conversation, as a switch
  always did. So does a process with no reader set.
- **Owed until a turn has shown it.** The mark outlives a failed turn, and a
  thread set aside again before it was caught up is still as far behind as
  it was.

Still different on Codex: a budget counted in dollars does not count a run
on a plan, `--max-turns` has no equivalent (the call's timeout bounds it),
and there is no warm pool. That last one has about a second to win. With the
real prompt and tool server, a resumed turn starts 0.61 to 0.69 s after its
process does (3 runs), and the reply waits 0.37 to 0.44 s more for the
process to exit (5 runs; the runner waits so the next resume finds the
thread written). Holding the prompt back does not let the process set up
ahead of it: the setup starts when its input ends. A process that stays up
means running turns through `codex app-server`, which is a second runner.

## stdout is sacred in MCP servers
`src/mcp/server.ts` speaks JSON-RPC over stdout. A stray `console.log` corrupts
the stream. `protectStdout()` redirects the console to stderr; don't remove it.
An unsupported zod type in a tool schema publishes an **empty** schema and the
model then guesses the call shape.

A stdio server has to leave when its input ends. The SDK's server transport
does not notice the end (SDK 1.32), and its client's `close()` ends the
child's input, waits 2 s for it to exit, then signals it. A person's MCP
bridge (`src/connections/bridge.ts`) stayed up for those 2 s at every close
until 2026-12-05, because the keyed service it had started kept it alive;
it now exits on `end`. Whether the CLI closes `src/mcp/server.ts` the same
way has not been measured.

---

# PART 2 — Architecture worth knowing

**Two repos.** This one (TypeScript/bun) and `imcore-bridge` (an Objective-C
dylib injected into Messages.app plus a TypeScript client). The harness pins
the bridge's GitHub release tarball, so an ordinary `bun install` needs only
this checkout.

**Working on the bridge itself** needs the sibling checkout back in the loop,
because the pinned tarball is a fixed version. Point the two files that matter
at it and a native rebuild again takes effect on the next Messages launch with
no install step:

```bash
ln -sfn ~/imcore-bridge/native/build/imcore-bridge.dylib \
        node_modules/imcore-bridge/native/build/imcore-bridge.dylib
ln -sfn ~/imcore-bridge/dist node_modules/imcore-bridge/dist   # only for client changes
```

`bun install` overwrites both, so redo them after one. Ship bridge changes by
cutting a bridge release and bumping the URL here; a local symlink is not a
state anything else can see.

**Modules are layered, and a test holds the layering.** A folder under `src/`
imports at runtime only from itself or from a lower layer
(`tests/architecture.test.ts`, list in `docs/architecture.md`). `model/`,
`claude/` and `codex/` are one module: the contract and dispatcher, and the
two backends. `cron/` is the job store everything writes to; `scheduler/`
runs a job when it fires. Until 2026-11-25, 20 of the 48 modules formed one
dependency knot while the files held only two import cycles: the files were
sound and 26 of them were in the wrong folder.

**Prompt composition, roughly per turn:**
- system prompt in the low tens of thousands of tokens (it was almost double
  that until SOUL.md was archived on 2026-08-28)
- person file for that conversation (several thousand tokens for an active one)
- recall injections, conversation history

**Person files are per-conversation. SOUL.md is EVERY turn of EVERY
conversation.** A token in SOUL costs roughly fifty times a token in one person
file. That asymmetry is the single most important budgeting fact in the repo.

**Text for some people goes in `[[prompt_sections]]`, never behind an `if` in
the prompt builder** (since 2026-12-29). A section is a file in `persona/`, an
audience, and optionally a longer file the same audience can open. The home
notes were in every conversation but a guest's, 11 KB with the rent and the
landlord, and 78 of the 83 group chats held somebody from outside the
house. `promptSectionsFor` (`src/model/prompt-sections.ts`) is the
one place that decides, and the prompt, the fingerprint and
`read_section_details` all ask it. Three things that are easy to get wrong:

- **It is asked whose conversation it is, not who sent the message.** A
  scheduled turn has no sender, and a group's prompt has to be the same for
  everyone in it.
- **A group is in when everyone in it is.** Its members come from chat.db: over
  83 groups nobody who had written was missing from the list, and all 8 people
  added later were on it (2026-12-29).
- **It is not a lock.** With full host access any conversation's shell can read
  `persona/`. It decides what the model is told, not what it could go and find.

**Memory layers (as of 2026-12-14):**
| layer | scope | in prompt? | written by |
|---|---|---|---|
| SOUL.md | global | every turn | `remember_about_self` |
| audience sections | the people listed | those conversations' turns | the operator |
| person file | one chat | that chat's turns | maintainer (auto) |
| operating principles | one chat | that chat's turns | consolidator (auto) |
| settled entries | one chat | that chat's turns, own allowance | `settle`, maintainer (auto) |
| standing rules | one chat | that chat's turns, as room allows | consolidator (auto) |
| domain notes | global | via recall only | `remember_about_subject` |
| archives | none | via recall only | archiver (auto) |

**The maintenance pipeline order is load-bearing:**
`append observations → CONSOLIDATE → archive`. Consolidating after archiving
derives a person's rules from a file the archiver already thinned. A test pins
the order; the failure is silent otherwise.

---

# PART 3 — Cost shape

Measured across four months of daemon logs: **cost per turn climbs steeply with
context size**, and the top bracket costs several times the bottom one. A
compaction roughly **doubles the cost of the next turn**, because it rewrites
the prompt prefix and turns cheap cache reads into expensive cache writes.

**The CLI's own compaction is not that threshold.** It has a limit of its own
(`CLAUDE_CODE_AUTO_COMPACT_WINDOW`; it compacts 33,000 below the number it is
given: at 67,442 for 100,000 and 299,670 for 333,000) and fires in the middle of a reply. It was a constant that came to
217k, against a harness threshold of 200k that waits for 90 s of quiet and
gives up waiting at 250k: a size that could not be reached. From 2026-12-21
to 25 the CLI compacted 344 times inside 146 turns, about a minute
each, and the harness 59 times between turns. It is worked out from the
threshold now (`cliCompactWindow`), half as much again, so the harness always
comes first. Replayed over those turns: 40 replies interrupted instead of 98,
a third fewer compactions, the same cost. The cost is flat because a cached
token is now read at a twentieth of the input price at any length; what costs
is writing the cache, which a longer stretch between compactions does less of.
What a conversation rests at between turns is still the 200k.

**What a compaction leaves behind decides how soon the next one comes.**
Measured 2026-12-29: the CLI's own figure for it is far too low (87k reported,
187k in the next call), and the summary was most of the rest. Asked to keep
everything, each summary carried the last one forward and added to it: 131,831
characters in the busiest conversation, 327 s to write, the next compaction
eleven minutes later. So the summary has a length now (`COMPACT_INSTRUCTIONS`),
and the stretch it replaces is written to `.record/` in the conversation's
folder first (`src/claude/work-record.ts`), by a `PreCompact` hook that runs for
both kinds. The model is told where after the compaction. Six things that are
easy to get wrong:

- **Shorter alone made it worse.** On 90 questions about three real
  conversations: 80 right with the old summary, 76 with a short one, 83 and 85
  with the short one and the record. Change the instructions only against a
  test like that.
- **Every kind of turn asks** (`src/channels/compaction.ts`). Only a person's
  message did, and 107 of 150 mid-reply compactions in five days were in
  scheduled turns, which grew a conversation and never sized it.
  `tests/compaction-every-turn.test.ts` fails for a new one that does not.
- **A conversation that starts high gets room.** The trigger is the threshold,
  or 100k over where it started after its last compaction, and never so late
  that the CLI is first (`compactTrigger`). At 200k that is 240k at most.
- **The prompt names the person from the conversation, not from whoever started
  the turn** (`conversationLabel`). A message had their name and a scheduled job
  their number, two lines near the top, and each change wrote the whole
  conversation to the cache again: 56 of 63 such resumes, against 60 of 203
  where the name held. Anything put in the system prompt has to be the same for
  every kind of turn.
- **An hour of cache is for a conversation that waits for a person.** What ends
  with its work (a sub-agent, a background call, a job in a session of its own)
  is started with `SHORT_CACHE_ENV`: 26 of 7,092 gaps between a sub-agent's
  calls were over five minutes, and the hour costs 1.6 times as much to write.
- **One `[compaction]` line when a conversation goes over, one when it is done.**
  There were up to 253 lines a day about waits that were canceled. The rest is
  at debug.

**A compaction puts old turns back word for word, and to it every turn is the
person's.** Found 2026-12-29, when a conversation came out of a compaction at
158,000 tokens and had not shrunk. Besides the summary, the CLI (2.1.358; not in
2.1.330, and in no changelog) carries over "the user's earlier messages", the
first and the newest, up to about 130,000 characters. The harness writes a turn's
history, recall, notes and scheduled events into that same message, so over 20
conversations 7.5% of what was carried was anybody's own words. So what the
harness adds goes in an aside (`src/util/aside.ts`), which reaches the model on
the turn and is left out afterwards. Seven things that are easy to get wrong:

- **An aside counts only at the start or the end of a turn.** Between a header
  and the words it is kept whole, with its tag made inert. That was the first
  layout tried; every unit test passed and a real compaction kept all of it.
  `outsideAsides` follows the CLI's rule now. Check a change of layout against
  the CLI, not against the test.
- **Never send an aside alone.** Mid-turn, the CLI passes one on with the
  system's authority. A line saying what it is stands outside (`labelled`).
- **Other people's words stay outside**: a guest's, a relayed message, a quoted
  reply, a linked page. An aside reads as the harness speaking. And nobody else
  can write the tag: `withoutReminderTags` where their text comes in.
- **Every place that starts a turn does it.** Proactive, recovery and relay turns
  were missed on the first pass. `tests/aside.test.ts` lists the places that call
  `runModel` and fails for a new one.
- **Codex and the work record do not know the mark.** They are given the text
  without it (`asideShown`).
- **The CLI can change this in any update.** `[compaction] done` says
  `kept_messages` and `kept_chars`, and is a warning when text of ours is in it.
- **Skills opened through the CLI's `Skill` tool come back at every compaction**
  for the life of the conversation, up to 25,000 tokens. The tool is gone, but a
  conversation that used it still carries them in its transcript.

Nothing measurable was lost: on 90 questions about three real conversations, 81
right with the old turns carried over, 79 with the asides left out and 78 with
none carried at all. The CLI's switch that turns the whole thing off
(`DISABLE_TELEMETRY`) also changes its own system prompt, safety rules included.
Do not use it.

**The CLI sends more than the prompt.** Of the 58,000 tokens the operator's
conversation started with on 2026-12-29, 32,000 were ours. The CLI's list of plugin
and bundled skills was 6,900, and built-in tools a chat has no use for were 5,400,
in every conversation and every sub-agent. A bare request went from 21,138 tokens to
8,190 by naming those tools in `disallowedBuiltinTools`, which takes the definitions
out of the request (CLI 2.1.358). Four things that are easy to get wrong:

- **The `Skill` tool brings its list with it.** Put it back and the 6,900 come
  back, and so does a copy of each skill opened through it after every compaction.
  A plugin's skills are in our own index instead (`src/skills/plugins.ts`), one line
  for the skill it is entered through, and open with `read_skill`.
- **Eight of our own tools are not looked up** (`src/mcp/up-front.ts`, since
  2027-01-02). The rest are deferred, and 87 of 245 turns with a person spent a
  model call looking one up before their first text. They cost about 3,200
  tokens in every conversation, so the list has a budget, and a helper gets none.
  The mark is `_meta["anthropic/alwaysLoad"]` on the tool.
- **A new CLI can add a tool.** The transcript's `api-request-shape` line has what a
  request really held; the prompt's own size test cannot see it.
- **Our skill index stays.** It is about 1,500 tokens. On 45 real messages whose
  skill was known, the right one was opened 24 times with it, 20 with the names
  alone and 18 with no list and only the matcher (`[skill_suggest]`) naming one.

Therefore: never "just raise the compaction threshold." The lever is shrinking
fixed overhead, not carrying more context. Compaction at a fraction of the
model's window looks absurd and is actually correct cost control. The actual
figures are in `CLAUDE.local.md`.

---

# PART 4 — The three big fixes, and the bug shapes behind them

## A. Sends were misrouting (root cause found 2026-08-28)

`[IMChat sendMessage:]` wraps `_sendMessage:adjustingSender:shouldQueue:` with
**adjustingSender:YES**. On macOS 26 that makes Messages rewrite the chat's own
recipient after the send: `__kIMChatRecipientDidChangeNotification` fires and
the chat's identity becomes the account owner's address. The message that
triggered it arrives fine; the **next** one misroutes. Hence every-other-message
failure, and the sidebar showing the owner's own name on someone else's thread.

Fix: dispatch through `IMChatRegistry _chat:sendMessage:`. Not
`adjustingSender:NO` directly: independent reverse engineering (openclaw/imsg)
found that path "may silently drop items in some macOS 26 states", and a
dropped message is worse than a relabelled chat the guard catches.

**How it was found:** diffing `/usr/bin/log show --predicate 'process ==
"Messages"'` between a bridge send and the same message typed by hand in the
UI, from an identical starting state. Three attempts at guessing selectors
failed first. This is undocumented anywhere online.

## B. The recurring bug shape: a size gate that can never reach its target

Found **three times** in one day:
1. Person files: `Open Items` was 66% of the file and exempt from archiving
2. SOUL.md: the archiver's `^##\s+` regex cannot match a `###` heading. Every
   `###` subsection was invisible, and one grew to half the system prompt while
   the gate reported nothing to do
3. Person files again: `Our Dynamic` was exempt while being exactly what the
   new principles layer replaces

**Shape: "the limit can't be reached because the dominant content is exempt."**
When you fix one, search for siblings.

## C. Memory accumulated but never became judgment

Every learning path was append-only. Files got longer, never wiser: one had 105
observations, three of which separately circled the same rule without ever
becoming it. An observation reaches a reply only through semantic recall, so
the majority of turns that use no tools get none of them and read generically.

Fix: a consolidation pass asking a different question ("what are the RULES, and
which did today contradict") that may rewrite, merge and retire. Ten rules from
105 observations, in about twenty seconds. It is net token-negative once
coupled with archiving the section it replaces. Grounded in prior art:
Generative Agents (reflection with citations), ReasoningBank (distilled
strategy), MemGPT (core vs archival memory).

---

# PART 5 — Design principles this codebase already holds

These are in the memory files and the code comments. They were earned:

- **Model-driven features, not automation.** Improvements should be things the
  model wields, not background housekeeping.
- **Never suppress a reply programmatically.** Fix double-replies with
  bookkeeping and context, never by blocking the model from speaking.
- **No emojis in any UI.** Text labels or CSS icons.
- **Lapsing is the design constraint.** Tools die when staying current becomes
  work. Never require input to stay true.
- **Derive from the keyed source**, never from prose a model filled in.
- **Careful producer, trusting consumer is not a boundary.** Validate where the
  value is used.
- **A guard taken on one path is not a guard.**
- **Verify against the system of record.** "Sent" is a claim; chat.db is the
  outcome. A test that cannot fail is a decoration: break the thing it guards
  and watch it go red before trusting it.

---

# PART 6 — Publishing hygiene

- Real handles, names, addresses and coordinates never go in tests, skills,
  docs or example config. Use `+1555…` numbers, `example.com` addresses and
  `bot@example.com` for the bot's own account.
- Deployment specific docs go in `docs/private/` (gitignored). Guest campaign
  briefs go in `campaigns/` and only `campaigns/example.md` is tracked.
- Before a push: `git diff config.example.toml`, and `git status` for anything
  under `docs/private/`, `campaigns/`, or a root-level image.
