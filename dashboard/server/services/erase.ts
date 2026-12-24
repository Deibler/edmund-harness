import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { killAgentProcess } from "../../../src/agents/spawn.ts";
import { AgentStore } from "../../../src/agents/store.ts";
import type { Agent } from "../../../src/agents/types.ts";
import { type BgJob, BgJobStore } from "../../../src/background/store.ts";
import { CallStore } from "../../../src/calls/store.ts";
import { clearPending } from "../../../src/channels/session-queue.ts";
import { ErrandStore } from "../../../src/concierge/errands.ts";
import type { Config } from "../../../src/config/config.ts";
import { ConnectionStore } from "../../../src/connections/store.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import type { GhostPrefsStore } from "../../../src/ghost/prefs.ts";
import { eraseIdeations } from "../../../src/ideation/portal.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import { PEOPLE_DIR, personFilePath } from "../../../src/model/persona.ts";
import { snapshotPathFor } from "../../../src/model/subject-freeze.ts";
import { sandboxDir } from "../../../src/persona/sandbox.ts";
import { RefreshScriptStore } from "../../../src/refresh/store.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { type SessionKey, chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import { LearnedNames } from "../../../src/sessions/learned-names.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import { shelfRoot } from "../../../src/shelf/shelf.ts";
import { TopicStore } from "../../../src/topics/store.ts";
import { DataTriggerStore } from "../../../src/triggers/store.ts";
import { eraseWebsite } from "../../../src/webchat/erase.ts";
import { type IndexedAs, eraseFromIndex, indexedAs } from "./eraseIndex.ts";
import { type WipeResult, countFiles } from "./portalData.ts";

/**
 * "Erase everything": all that is kept for one conversation and its tasks.
 * `tests/erase.test.ts` names every table and says whether it is emptied here
 * or why it is left, so a new one has to be decided on.
 *
 * What could still write is ended first, and the search index goes last. Each
 * step is on its own: one that fails says so, and the ones after it still run.
 */
export async function eraseAll(args: {
  sessionKey: SessionKey;
  config: Config;
  prefs: GhostPrefsStore;
  crons: CronStore;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  /** Where notes about people are kept. Only a test has another. */
  peopleDir?: string;
}): Promise<WipeResult> {
  const { sessionKey, prefs, crons, state, config, chatDb, contacts } = args;
  const dataDir = config.paths.data_dir;
  const who = chatIdFromKey(sessionKey);
  if (!who) throw new Error("an erase needs a conversation");
  const group = isGroupSession(sessionKey);
  const notes = group ? null : personFilePath(who, args.peopleDir ?? PEOPLE_DIR);

  const detail: string[] = [];
  const step = async (name: string, run: () => string | null | Promise<string | null>) => {
    try {
      const said = await run();
      if (said) detail.push(said);
    } catch (err) {
      console.error(`[portal] erase: ${name} failed`, err);
      detail.push(`${name}: failed`);
    }
  };
  /** Only where the database is: opening a store makes one. */
  const inStore = async <S extends { close(): void }>(
    file: string,
    Store: new (dataDir: string) => S,
    use: (store: S) => string | null | Promise<string | null>,
  ) => {
    if (!existsSync(join(dataDir, "db", file))) return null;
    const store = new Store(dataDir);
    try {
      return await use(store);
    } finally {
      store.close();
    }
  };

  let indexed: IndexedAs | null = null;
  try {
    indexed = indexedAs({ sessionKey, chatDb, contacts, notes: notes && basename(notes) });
  } catch (err) {
    console.error("[portal] erase: could not tell what the search index has of theirs", err);
  }

  await step("data triggers", () =>
    inStore("triggers.db", DataTriggerStore, (s) => counted(s.erase(sessionKey), "data trigger")),
  );
  await step("refresh scripts", () =>
    inStore("refresh.db", RefreshScriptStore, (s) =>
      counted(s.erase(sessionKey), "refresh script"),
    ),
  );
  await step("errands", () =>
    inStore("errands.db", ErrandStore, (s) => counted(s.erase(sessionKey), "errand")),
  );

  let agents: Agent[] = [];
  await step("sub-agents", () =>
    inStore("agents.db", AgentStore, async (store) => {
      agents = store.list({ within: sessionKey });
      await stop(agents.map((a) => store.finishIfActive(a.id, "canceled", null, "erased")?.pid));
      for (const a of agents) removeAgentFolder(a);
      return counted(store.erase(sessionKey), "sub-agent");
    }),
  );
  let jobs: BgJob[] = [];
  await step("background jobs", () =>
    inStore("bg_jobs.db", BgJobStore, async (store) => {
      // An agent's own jobs are kept under its id.
      jobs = [sessionKey, ...agents.map((a) => `agent:${a.id}`)].flatMap((key) => store.erase(key));
      await stop(jobs.filter((j) => j.status === "running").map((j) => j.pid));
      return counted(jobs.length, "background job");
    }),
  );
  await step("scheduled tasks", () => {
    const ahead = crons.listForPortal(sessionKey).length;
    for (const key of new Set([sessionKey, ...jobs.map((j) => j.sessionKey)])) crons.erase(key);
    return counted(ahead, "scheduled task");
  });

  await step("conversation memory", () => {
    for (const thread of state.eraseThreads(sessionKey)) {
      clearPending(thread, dataDir);
      rmSync(snapshotPathFor(dataDir, thread), { force: true });
    }
    return "conversation memory reset";
  });
  await step("workspace", async () => {
    const root = sandboxDir(sessionKey);
    const files = existsSync(root) ? countFiles(root) : 0;
    await rm(root, { recursive: true, force: true });
    const said = counted(files, "file");
    return said && `workspace: ${said}`;
  });
  await step("personal notes", () => (notes && removeNotes(notes) ? "personal notes file" : null));
  await step("files at your link", () =>
    counted(emptyShelf(dataDir, sessionKey), "file at your link", "files at your link"),
  );
  await step("proactive-message records", () => {
    prefs.setSnooze(sessionKey, null);
    return counted(prefs.deleteFires(sessionKey), "proactive-message record");
  });
  await step("the name you go by", () =>
    group
      ? null
      : inStore("state.db", LearnedNames, (s) => (s.forget(who) ? "the name you go by" : null)),
  );
  await step("pages made for you", () =>
    counted(eraseIdeations(dataDir, sessionKey), "page made for you", "pages made for you"),
  );
  // With the logins saved for them.
  await step("connected accounts", () =>
    inStore("connections.db", ConnectionStore, (s) =>
      counted(s.deleteForSession(sessionKey), "connected account"),
    ),
  );
  await step("calls", () =>
    inStore("calls.db", CallStore, (s) => counted(s.erase(sessionKey), "call")),
  );
  // With its files, and every browser signed in to it.
  await step("website messages", () =>
    counted(eraseWebsite(dataDir, sessionKey), "website message"),
  );
  await step("topics", () =>
    inStore("topics.db", TopicStore, (s) => counted(s.erase(sessionKey), "topic")),
  );
  await step("search index", () => {
    if (!indexed) throw new Error("it is not known what is theirs");
    return eraseFromIndex(config, chatDb, indexed);
  });

  return { removed: detail.length, detail };
}

const counted = (n: number, one: string, many = `${one}s`): string | null =>
  n > 0 ? `${n} ${n === 1 ? one : many}` : null;

const STOP_WITHIN_MS = 3_000;

/**
 * End these runners, each with its whole process group, and wait until they
 * are gone: one writes what it had as it stops, and that must land before the
 * files are removed.
 */
export async function stop(
  pids: ReadonlyArray<number | null | undefined>,
  withinMs = STOP_WITHIN_MS,
): Promise<void> {
  const running = pids.filter((pid): pid is number => typeof pid === "number" && pid > 0);
  for (const pid of running) killAgentProcess(pid);
  const until = Date.now() + withinMs;
  while (running.some((pid) => signal(pid, 0)) && Date.now() < until) await Bun.sleep(50);
  for (const pid of running) signal(pid, "SIGKILL");
}

/** To the whole group; false once there is none. */
function signal(pid: number, how: 0 | "SIGKILL"): boolean {
  try {
    return process.kill(-pid, how);
  } catch {
    return false;
  }
}

/** An agent's folder is `agents/<its id>` in a workspace. Nothing else is removed on the word of a row. */
function removeAgentFolder(agent: Agent): void {
  const dir = agent.sandboxPath;
  if (basename(dir) !== agent.id || basename(dirname(dir)) !== "agents") return;
  rmSync(dir, { recursive: true, force: true });
}

/**
 * The notes file, its archive and the copies made before either was rewritten.
 * By the whole name: one phone number can be the beginning of another.
 */
function removeNotes(path: string): number {
  const name = basename(path);
  const copy = `${name}.bak`;
  let removed = 0;
  for (const dir of [dirname(path), join(dirname(path), "archive")]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry !== name && entry !== copy && !entry.startsWith(`${copy}-`)) continue;
      rmSync(join(dir, entry), { force: true });
      removed++;
    }
  }
  return removed;
}

/**
 * What was handed to them at a permanent link. The link stays theirs, with
 * nothing at it. Read, not asked of `shelfToken`, which makes one; and the
 * token has to look like one, or the folder would be everybody's.
 */
function emptyShelf(dataDir: string, sessionKey: SessionKey): number {
  const root = shelfRoot(dataDir);
  const list = join(root, "tokens.json");
  if (!existsSync(list)) return 0;
  const token = (JSON.parse(readFileSync(list, "utf8")) as Record<string, unknown>)[sessionKey];
  if (token === undefined) return 0;
  if (typeof token !== "string" || !/^[a-f0-9]{32}$/.test(token)) {
    throw new Error("the shelf's token is not one");
  }
  const dir = join(root, token);
  if (!existsSync(dir)) return 0;
  const entries = readdirSync(dir);
  for (const entry of entries) rmSync(join(dir, entry), { recursive: true, force: true });
  return entries.filter((name) => name !== "index.json").length;
}
