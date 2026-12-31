# Development

How to change this codebase without breaking the parts that took months to
get right.

## The loop

```bash
bun run dev              # daemon in the foreground with reload
bun run typecheck        # tsc --noEmit over src, cli, scripts, integrations
bun run lint             # biome check
bun test ./tests/        # the suite; the ./ matters, see below
bun run knip             # unused files, exports, dependencies
```

All four gates should be clean before a change lands, and CI fails on each.
The typecheck runs with `noUnusedLocals`, so an unused import or local is an
error, and knip fails on an export nothing imports. Biome runs at 100
columns with a few rules deliberately off: unused template literals (backticks
are the convention here), control characters in regexes (ANSI and `chat.db`
decoding need them), and non null assertions. `noExplicitAny` is a warning;
the remaining ones are real.

## Continuous integration

Every push to `main` and every pull request runs `.github/workflows/ci.yml`
on a macOS runner: the imcore-bridge client is checked out beside the
harness and built, then typecheck, lint, the test suite and a dependency
audit at high severity run. Knip runs last and fails the build on an unused
file, export or dependency. `main` only accepts pull
requests whose checks passed. Dependabot opens weekly update pull requests
for the three package roots and the workflow actions.

Versions come from changesets. `bun run changeset` records a change;
`.github/workflows/release.yml` keeps a "Version packages" pull request open
and tags the release when it merges. The package is versioned and tagged,
not published to npm.

## Tests

`bun test ./tests/`, with the `./`. Without it bun treats the argument as a
name filter over the whole checkout, so it also runs vendored specs and any
worktree copies under `sandbox/`, and the file descriptors that sweep holds
open leave child processes' piped output empty. `tests/_setup.ts` is preloaded through
`bunfig.toml` and points the sandbox root at a temporary directory, because
tests once wrote hundreds of fake proactive decisions into live telemetry.

Some tests are opt in through environment variables because they call a live
model, load the speech model or record the screen: `RUN_GHOST_SMOKE`,
`RUN_WORKER_SMOKE`, `RUN_KOKORO_SMOKE`, `EDMUND_LIVE_SCREEN`. Others skip on a
machine without what they need, such as ffmpeg, `pdftotext` or opencode.

No test is known to fail now and then. One that fails on a change that did not
touch it has a fault: run its file with `bun run test:stalls`, which stops the
test processes at random moments, and do not just run it again.

### Which tests run

A pull request runs the test files that would read something else than when
they last passed, in an earlier commit of it or on `main`. `main` runs all of
them after every merge. `scripts/test-cache/` does it:

- **What a test reads is watched, not worked out.** A small library is loaded
  into `bun test` and into what the tests start (`reads.c`), and writes down
  every file opened, looked for or listed. So a path put together at run time
  is seen like any import, and so is a file that was looked for and not there.
- **What cannot be followed is run every time.** macOS does not let the library
  into its own programs. A test that starts one that may read more than its
  arguments name, that writes to the checkout or that asks git gets no record.
  The list of programs that read only what they are given (`GIVEN`, `reads.ts`)
  makes this faster, and leaving one out costs a run and nothing else.
- **No folder is named.** A new part, front end or service needs no edit here.
  Which lock file a test depends on follows from the `node_modules` it loaded
  from, the settings all of them go by from what the runner opened, and a copy
  such as CI's `config.toml` from having the content of a tracked file.
- **A pass is good for a week**, and a failure takes back every pass before it.

The step "Choose" in the job "which tests" lists what runs and why. When a test
fails on `main` that would have been left out, the run says so: it is not
steady, or it reads something that is not seen, and either is a fault to fix.

Two habits that matter more here than usual:

- **Prove a test can fail.** After writing a guard, break the thing it guards
  and watch the test go red, then restore it. One guard in this project's
  history matched a substring in an unrelated line and passed for every broken
  call site.
- **Verify against the system of record.** A send that returns success may
  have landed in the wrong chat. Tests that touch delivery should check
  `chat.db` fixtures, not return values.

## One pipeline

Inbound goes `InboundMessage` to `SessionPipeline.enqueue` to `handleBatch`
to `runModel` to `sendDeliver`. Never bypass it, never spawn a model CLI
outside the runner, never write a send that skips the deliverer. Every
proactive and recovery path wakes a session by inserting a one-shot cron row,
and that is the only door. If you need a new way in, use that one.

Use the factories: `sessionKeyFor` for keys, `src/db/open.ts` for SQLite,
`src/util/log.ts` for logging, `src/util/ids.ts` for ids. Hand built session
key strings are how the bot once answered itself.

## Where code goes

A module is a folder under `src/`, and each sits in a layer
([architecture.md](architecture.md#layers)). `tests/architecture.test.ts`
fails on an import from a lower layer into a higher one, so the question
"where does this file go" has a checked answer: with what it depends on, below
what depends on it. A new folder has to be added to the layer list in that
test before anything can import from it.

When the test stops you, move the code. Something low that reaches up for one
helper usually means the helper belongs lower. Add to the exception list only
when a move or an injected dependency would be worse, and write down why.

Before moving or renaming a file, check two lists: the entry points in the
architecture test, which launchd and generated configs start by path, and
`tests/sandbox-api.test.ts`, which holds what the assistant's own sandbox
scripts import. A file that builds a path from its own location
(`import.meta.url`) breaks silently when it moves to another depth; the
compiler does not read path strings.

## Things that will bite you

- **MCP stdout.** `src/mcp/server.ts` speaks JSON-RPC on stdout. A stray
  `console.log` anywhere in that process breaks every tool. `protectStdout()`
  redirects the console; leave it.
- **Tool schemas.** A zod type the MCP SDK cannot serialise publishes an empty
  schema and the model guesses the arguments. Tests pin the published schemas.
- **The bridge build.** In the bridge repository, `make -C native` sometimes
  only re-signs. `touch native/src/*.m` first and look for `clang`. A rebuilt
  library loads on the next Messages launch.
- **Gitignored state.** `config.toml`, `persona/`, `data/` and `sandbox/` are
  local. A `git revert` leaves them as they were.
- **The compaction threshold** is cost control. Read [costs.md](costs.md)
  before touching it.
- **The send guard** (`chat_mismatch`) is a true positive. Fix resolution,
  never the guard.
- **Maintenance order** is append, consolidate, archive. A test pins it.
- **`log` may be shadowed** in your shell. `/usr/bin/log`.

## Adding a tool

Tools live in `src/mcp/tools/*.ts` as `ToolDef` objects with a zod input
schema and a handler, and are assembled in the server. If the tool sends
anything, go through the bridge control socket via `invoke()`; do not open a
second bridge. If it writes files, use the sandbox path from the context and
`assertPathSafe`. Add the tool's name to nothing else; the skill drift test
harvests names automatically.

## Adding a config key

Add it to its section in `src/config/schema/` with a default and a
doc comment, then to `config.example.toml` with a comment, then to
[configuration.md](configuration.md). `tests/config-keys.test.ts` fails while
the example lacks it.

## Claude Code settings

`.claude/settings.json` is tracked and applies to anyone who opens this
repository in Claude Code. It does not reach the daemon's workers: they run
with `--setting-sources ""` (`ISOLATED_SETTINGS_ARGS` in
`src/model/direct-env.ts`), and the CLI only ever read project settings from
a worker's own sandbox, not from the repository. A write guard and a media
delivery hook lived here and never ran for a worker as a result; both are
gone. What confines a worker is `disallowedBuiltinTools` in
`src/security/policy.ts` and the MCP server's own path checks.

## Where the design reasoning lives

`docs/design/` holds the plan written before each subsystem, kept as a record
of why. `docs/research/` holds the literature review behind the memory layers.
`CLAUDE.md` holds the landmines and the three big fixes. When you learn
something the hard way, that file is where it goes, and if what you learned is
an invariant, a test is where it goes.
