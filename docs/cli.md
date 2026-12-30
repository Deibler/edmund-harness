# The edmund command

`bin/edmund` is a small bash launcher that runs `cli/main.ts` with bun from
the repository root. Run `./bin/edmund install` once to symlink it onto your
PATH, after which every example below is just `edmund`.

Flags take `--flag value`, `--flag=value`, or `-f value`. An unknown command
exits 2, an error exits 1, and output drops colour when not on a TTY or when
`NO_COLOR` is set. `EDMUND_REPO` overrides the repository root.

## Services

Four launchd jobs can be managed. Pick one with a flag or omit the flag to act
on all of them.

| Flag | Job | Port |
|---|---|---|
| `--harness` | the daemon | none |
| `--dashboard` | operator dashboard and user portal | 4747, 4749 |

| Command | What it does |
|---|---|
| `edmund start [target] [--local]` | Load every launchd job that is not running, all at once, and wait for each to be ready: the daemon's ready file, the ports answering. A service already running is left alone. As it boots, the daemon resumes the sub-agents the last stop or shutdown cut off. `--local` runs one target in the foreground instead, after removing its launchd job. |
| `edmund stop [target]` | Unload the launchd jobs and wait until the processes are gone. They stay stopped until `edmund start` or the next login; `kill` keeps them off across a login. Stopping the daemon also pauses its running sub-agents, which the next start resumes in the same conversations. |
| `edmund restart [target]` | Restart every target at once and wait for each to be ready, with the state of each on screen meanwhile. The daemon is first asked whether it would start, and is not restarted if it would not. Sub-agents carry on through a restart. A job started less than 30 s ago is unloaded and loaded instead of kicked, because launchd holds a kick for the rest of its `ThrottleInterval` with the job down. |
| `edmund status [target]` | launchd state, pid, uptime, who holds the port, URLs, config mtime, log size. |
| `edmund kill [target]` | Remove the launchd job and terminate any stray local process: stopped, and not started again by a login. |

These five act on what was typed or not at all. `--help` prints the command's
usage. A flag the command does not have, or a service named without its
dashes (`edmund restart harness`), is refused with exit status 2 before
anything is stopped: both used to be ignored, which made them "all of them".

The daemon is not a system daemon. It is a user LaunchAgent, so it starts at
login rather than at boot, and it runs as you.

## Logs

```
edmund logs [--follow] [--all] [--debug|--info|--warn|--error] [--session X] [--scope Y] [--grep RE] [-n 200]
edmund logs --dashboard
edmund logs channels
edmund logs <channel> [--since 2h] [-f] [--session X] [--grep RE] [--warn|--error] [--json] [-n 200]
edmund logs errors [--since 2h]
edmund logs traffic [--since 24h] [--json]
edmund logs trace <turn id | part of a name> [--at 14:05] [--minutes 5] [--all] [--json]
edmund logs tidy
```

Tails `logs/daemon.log` as a story of what the model is doing and for whom:

```
20:23:46  INFO  message   Axolotl crew          ← Sam Rivera          2 msgs, 1 attachment
20:23:46  INFO  model     Axolotl crew          working               cold start
20:24:54  INFO  step      Axolotl crew          Bash                  Check v1 support usage
20:52:13  INFO  subagent  Axolotl crew          started               "Build a candidate sourcing list"
20:52:19  INFO  step      ↳ 2762f4 Axolotl crew web_search            "superintendent open to work"
20:48:46  INFO  model     Axolotl crew          done in 24m60s        43 steps · 202-char reply · $29.68 session
          ·     still working: Sean Conway 3m, 4 steps, last Bash
```

The who column names the person or group (from Contacts and Messages), and
`--session` matches a name as well as a handle (`--session sam`). Each
conversation has its own color, a bar down the left edge and its name in that
color, so one thread can be followed through a long, interleaved log; a
subagent's lines take the color of the conversation that spawned it.
`FORCE_COLOR=1` keeps the colors through a pipe (`| less -R`). Each model
step is one line saying what it does (a Bash step's description, the file it
read, the text it sent); the tool server's duplicate lines are hidden and
failures are kept. Subagents show when they start, what they do and when they
finish; scheduled wake-ups and background jobs show too. Heartbeat lines
(mirror reconnects, widget refreshes, recall progress, pool stats) are
hidden, and any line the view does not recognise is shown as it is. While
following, a line each minute names every turn still running. `--all` shows
every line in the raw columns (time, level, scope, session, event). Level
flags are additive. Continuation lines inherit the parent's verdict, so a
stack trace stays with its error.

A first word selects the channel files beside the operational log
([operations](operations.md#logs) lists what each holds). `edmund logs
channels` shows them with their sizes; `edmund logs net-out --since 2h` reads
one; `edmund logs errors` is every warning and error from every process;
`edmund logs trace <turn id>` reads one turn back across all of them, and
`edmund logs trace <name> --at 14:05` one conversation around a time (a clock
time is today's on this machine, or yesterday's when it has not come yet).
`edmund logs tidy` compresses, expires and archives now. The channel goes
before the flags: `-f net-out` reads as "-f, with the value net-out".

## Data

```
edmund data audit [--all]
edmund data clean [--apply]
edmund data migrate [--apply]
```

`audit` holds `data/` against the declared layout: what each entry is and
what writes it, what a removed feature left behind, hand-made backups, and
what nothing accounts for. `clean` lists what it would move to
`data/.trash/<day>/` (retired entries, stale undeclared files, backups older
than 30 days) and which
expired cache files it would delete; `--apply` does it. Nothing the layout
does not know is touched, and a file a process has open stays where it is.
`migrate` moves a folder from the old flat layout into the grouped one and its
logs out to `logs/`: stop every service first ([operations](operations.md#the-data-folder)).

## The security watch

```
edmund watch [status]
edmund watch incidents
edmund watch ok <id> | undo <id>
edmund watch resume [chat]
edmund watch drill
edmund lockdown
edmund lockdown off
```

`watch` shows the mode, how many tool calls were seen, tripped, held and
refused since the daemon started, what is paused and what is open.
`ok <id>` reverses what was done for an incident and stops that shape being
raised again; `undo <id>` reverses it once. `resume` lets a paused chat take
turns again. `lockdown` closes every quick tunnel and share, takes the shell
from workers, messages nobody but the operator, turns the web tools off, and
signs everybody out of the website, which stays closed;
`lockdown off` puts back what it unloaded. Both lockdown commands work with
the daemon down ([the security watch](watch.md)). `drill` runs four staged
attacks through the live watch and exits 1 if any was not raised and
contained within a minute.

## Sessions

```
edmund sessions list
edmund sessions reset <key>      # drop the provider thread id; next turn starts cold
edmund sessions compact <key>    # compact the Claude transcript's images
edmund sessions heal <key>       # run the healer for the last failure class
edmund sessions invoke <key>     # heal, then run a recovery turn over unanswered messages
edmund sessions rerun <key>      # same, ignoring the recovery cooldown
edmund sessions wipe <key>       # delete the session row and its transcript
edmund sessions pending          # orphaned inbound acks
```

`invoke` and `rerun` make the model send a message to the person. Use them
when a conversation is stuck and you have read the log.

### Proactive settings per session

```
edmund sessions brownnose list
edmund sessions brownnose show <key>
edmund sessions brownnose enable <key>
edmund sessions brownnose disable <key> [--reason "..."]
edmund sessions brownnose reset <key>
edmund sessions brownnose invoke <key> [--force] [--fire-now] [--dry-run] [--brief "..."]
edmund sessions brownnose invoke <key> --yes [--nudge "..."] [--fire-now]
```

`invoke` runs a real ghost tick outside active hours, and the ghost may still
say no. `--force` bypasses the budgets, `--dry-run` decides without queuing,
and `--brief` skips the ghost and queues an operator-authored proactive
message.

`--yes` forces one: the ghost prepares the message as on any tick and it is
sent, whatever pacing says. `--nudge` says what it should be about, and
`--fire-now` sends it as soon as the brief is ready instead of at the moment
the ghost picks. A chat that is switched off is still refused, and allowed
hours still apply. See [Forcing one](proactive.md#forcing-one).

## Scheduling and agents

```
edmund cron list [--session K]
edmund cron delete <id>
edmund cron cancel-pokes <session>

edmund agents list [--status waiting|running|done|failed|canceled] [--session K]  # tool jobs too
edmund agents channel <job> [--helper NAME] [--kind finding|decision|question|...] [--follow]
edmund agents post <job> "text"      # to that conversation's Edmund, who passes it on
edmund agents stop <job | helper>
edmund agents links <session> [on|off]       # whether they are given links to follow a job by
```

`post` and `stop` are the operator's: from inside a conversation or a helper
they are refused, because what they do is put down as the operator's word.

## Skills

```
edmund skills list
edmund skills search [query]
edmund skills install <name> <owner/repo>
edmund skills uninstall <name>
edmund skills approve <name>       # a marketplace skill that ships scripts is inert until approved
edmund skills disable|enable <name>
edmund skills curated              # what the curator wrote and how often it was read
edmund skills curate-now           # force a curator and lifecycle pass
edmund skills consent              # decisions people made about published skills
```

Marketplace installs are limited to `[skills_marketplace].allowed_sources`.

## Announcements

```
edmund announce add --title T --body B [--link tab] [--min-active-days N] [--starts ISO] [--expires ISO]
edmund announce list | status [id] | retire <id> | who
```

Announcements never send a message. `who` shows who would currently be
offered one. The body is scanned for anything that looks like a person's
name or handle and refused if it finds one.

## Credits

```
edmund credits list
edmund credits show <handle>
edmund credits mode <handle> wallet|house
edmund credits grant <handle> <usd>
edmund credits sync <handle>
edmund credits pause|resume <handle>
edmund credits liability
```

Balances come from OpenRouter and payments from Stripe, read live. There is
no local ledger to get out of sync.

## Portal links

```
edmund portal link <handle>      # the person's current portal link
edmund portal revoke <handle>    # invalidate every link issued so far; prints the new one
```

A portal link is a bearer credential scoped to one conversation. Revoke it
when a phone is lost or a screenshot went somewhere it should not have. The
next proactive message, or the next `get_portal_link`, carries the new link.

## Everything else

| Command | What it does |
|---|---|
| `edmund dashboard [--pin <4-8 digits>] [--logs [-f]]` | Show dashboard state, set the PIN, or tail its log |
| `edmund config show [section]` | Print the loaded config with secrets masked to their last four characters |
| `edmund config path` | Where the config file is |
| `edmund config tidy` | Lay `config.toml` out by how often each part changes (backup kept; refuses if a value would change) |
| `edmund install` | Symlink `bin/edmund` into `/opt/homebrew/bin` or `/usr/local/bin` |
| `edmund help` | Top level help |

There is deliberately no `config set`. Validated writes go through the
dashboard's Settings pages, which back up the file before every change.

## From another Mac

`bin/edmund-remote` runs each command on the harness Mac over ssh, so
`edmund logs -f`, `edmund restart` and the rest work from a laptop as they do
there. It needs `ssh <host>` to log in without a password, and `edmund
install` run on the harness Mac. On the other Mac, once:

```
scp <host>:edmund-harness/bin/edmund-remote ~/.local/bin/edmund
mkdir -p ~/.config/edmund && echo <host> > ~/.config/edmund/host
```

`<host>` is whatever `ssh` takes: a `Host` alias, or `user@name.local`.
`EDMUND_HOST` overrides the file, and any directory on your PATH will do in
place of `~/.local/bin`. Typed at a terminal, a command gets a terminal on the
harness Mac too, so Ctrl-C and closing the window stop it there. Into a pipe
or a file, its output keeps plain newlines and drops colour unless
`FORCE_COLOR` is set. Paths and URLs in the output are the harness Mac's. To
update the copy, run the `scp` line again.
