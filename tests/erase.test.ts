/**
 * "Erase everything", against every store there is. Each table of each
 * database is named here: emptied of the person, or left, and why. A table
 * added later is in neither list and fails the first test.
 *
 * Beside the person stand two others whose rows must all survive: one whose
 * number begins with the person's own, and a group both of them are in.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { eraseAll, stop } from "../dashboard/server/services/erase.ts";
import { AlertStore } from "../src/alerts/store.ts";
import { AnnouncementStore } from "../src/announce/store.ts";
import { CallStore } from "../src/calls/store.ts";
import { ErrandStore } from "../src/concierge/errands.ts";
import { ConnectionStore } from "../src/connections/store.ts";
import { CreditStore } from "../src/credits/store.ts";
import { EvalStore } from "../src/evals/store.ts";
import { GhostPrefsStore } from "../src/ghost/prefs.ts";
import { GuestStore } from "../src/guests/store.ts";
import { IdeationStore } from "../src/ideation/store.ts";
import { recordModelOutcome } from "../src/media/model-scorecard.ts";
import { VectorStore } from "../src/memory/vector-store.ts";
import { snapshotPathFor } from "../src/model/subject-freeze.ts";
import { ensureSandbox } from "../src/persona/sandbox.ts";
import { loadPortalSecret } from "../src/portal/token.ts";
import { RefreshScriptStore } from "../src/refresh/store.ts";
import { taskKey } from "../src/sessions/key.ts";
import { LearnedNames } from "../src/sessions/learned-names.ts";
import { StateStore } from "../src/sessions/store.ts";
import { serveShelf } from "../src/shelf/serve.ts";
import { shelfRoot, shelfToken, shelveFile } from "../src/shelf/shelf.ts";
import { SmsStore } from "../src/sms/store.ts";
import { SpendLedger } from "../src/spend/ledger.ts";
import { DataTriggerStore } from "../src/triggers/store.ts";
import { DATA_LAYOUT } from "../src/util/data-layout.ts";
import { ClosedStore } from "../src/webchat/closed.ts";
import { newFileSlot } from "../src/webchat/files.ts";
import { PastTurns } from "../src/webchat/past-turns.ts";
import { PlainStore } from "../src/webchat/plain/store.ts";
import { SentFiles } from "../src/webchat/sent-files.ts";
import { TaskStore } from "../src/webchat/tasks.ts";
import { ChatWorld, dmOf, keyOf } from "./helpers/chat-world.ts";

type Someone = { key: string; handle: string; chat: string; mark: string };
const ALFA: Someone = {
  key: keyOf("+15550100042"),
  handle: "+15550100042",
  chat: dmOf("+15550100042"),
  mark: "alfa",
};
/** Theirs is the same number with one more digit. */
const BRAVO: Someone = {
  key: keyOf("+155501000421"),
  handle: "+155501000421",
  chat: dmOf("+155501000421"),
  mark: "bravo",
};
const GROUP: Someone = {
  key: "imessage:group:any;+;chat900",
  handle: "group-900",
  chat: "any;+;chat900",
  mark: "gamma",
};
const OTHERS = [BRAVO, GROUP];
const TASK = "3f2b8c1e-0000-4000-8000-00000000000a";

type Row = Record<string, string | number | null>;
const byKey = (p: Someone, key: string): Row => ({ session_key: key });

/** Emptied of the person: what says in a row whose it is. */
const ERASED: Record<string, (p: Someone, key: string) => Row> = {
  "state.db pending_outbox": byKey,
  "state.db inbound_ack": byKey,
  "state.db compaction_state": byKey,
  "state.db brown_nose_fires": byKey,
  "state.db learned_names": (p) => ({ handle: p.handle, session_key: p.key }),
  "cron.db jobs": (_p, key) => ({
    session_key: key,
    status: "active",
    schedule_json: '{"kind":"once","atMs":1}',
  }),
  "cron.db job_fires": byKey,
  "cron.db fresh_fire_notes": byKey,
  "cron.db fires_in_flight": (_p, key) => ({ job_json: JSON.stringify({ sessionKey: key }) }),
  "agents.db agents": (p, key) => ({
    parent_session_key: key,
    pid: null,
    status: "done",
    team_id: `job-${p.mark}`,
  }),
  "agents.db jobs": (p, key) => ({
    id: `job-${p.mark}${key === p.key ? "" : "-task"}`,
    session_key: key,
  }),
  "agents.db posts": (p) => ({ job_id: `job-${p.mark}` }),
  "agents.db post_reads": (p) => ({ job_id: `job-${p.mark}`, agent_id: `ag-${p.mark}` }),
  "agents.db claims": (p) => ({ job_id: `job-${p.mark}` }),
  "agents.db triggers": (p) => ({ job_id: `job-${p.mark}` }),
  "agents.db trigger_fires": (p) => ({ job_id: `job-${p.mark}` }),
  "agents.db job_links": (p) => ({ job_id: `job-${p.mark}` }),
  "agents.db link_wishes": (p) => ({ session_key: p.key }),
  "bg_jobs.db bg_jobs": (_p, key) => ({ session_key: key, pid: null, status: "done" }),
  "triggers.db triggers": byKey,
  "refresh.db refresh_scripts": byKey,
  "errands.db errands": (p) => ({ originator_session: p.key, target_session: "someone" }),
  "calls.db calls": (p, key) => ({
    id: `call-${p.mark}${key === p.key ? "" : "-task"}`,
    session_key: key,
    requested_by: null,
  }),
  "calls.db utterances": (p) => ({ call_id: `call-${p.mark}` }),
  "calls.db call_notes": (p) => ({ call_id: `call-${p.mark}` }),
  "calls.db call_requests": (_p, key) => ({ session_key: key, requested_by: key }),
  "calls.db call_commands": byKey,
  "ideations.db ideations": byKey,
  "ideations.db ideator_runs": byKey,
  "ideations.db interest_threads": byKey,
  "connections.db connections": (p) => ({ id: `con-${p.mark}`, session_key: p.key }),
  "connections.db oauth_flows": (p) => ({ connection_id: `con-${p.mark}` }),
  "webchat.db messages": (_p, key) => ({ session_key: key, files_json: "[]" }),
  "webchat.db sent_files": byKey,
  "webchat.db invitations": byKey,
  "webchat.db devices": byKey,
  "webchat.db group_keys": byKey,
  "webchat.db sign_in_notices": byKey,
  "webchat.db plain_words": byKey,
  "webchat.db past_turns": byKey,
  "webchat.db closed": byKey,
  "webchat.db tasks": (p) => ({ id: `task-${p.mark}`, session_key: p.key }),
  "topics.db topics": (p) => ({ id: `topic-${p.mark}`, session_key: p.key }),
  "topics.db topic_spans": (p) => ({ topic_id: `topic-${p.mark}` }),
};

/** Kept for the conversation only: nothing writes one under a task's key. */
const NEVER_A_TASKS = new Set([
  "state.db brown_nose_fires",
  "refresh.db refresh_scripts",
  "ideations.db ideations",
  "ideations.db ideator_runs",
  "ideations.db interest_threads",
  "webchat.db invitations",
  "webchat.db devices",
  "webchat.db group_keys",
  "webchat.db sign_in_notices",
  "webchat.db sent_files",
  "webchat.db plain_words",
  "webchat.db closed",
]);

const SMS_LINE = "the text-message line's own record, which its rules require";
const MONEY = "money that was paid, and what it bought";
const LEFT: Record<string, string> = {
  "state.db sessions": "their row stays for its times, without its model's threads (tested below)",
  "state.db cursor": "how far the daemon has read; nobody's",
  "state.db replayed_inbound": "row numbers only; without them old messages are answered again",
  "state.db message_routing": "row numbers only; without them old messages are answered again",
  "state.db turn_depth": "a number for the turn running now, rewritten by the next",
  "state.db brown_nose_prefs": "their settings, which the page says survive",
  "state.db bn_meta": "nobody's",
  "state.db guest_activations": "who may write to Edmund at all",
  "state.db vouched_handles": "who may write to Edmund at all",
  "state.db key_attempts": "who may write to Edmund at all",
  "state.db guest_message_log": "times only, for a guest's limits",
  "state.db buffered_messages": "from people not let in yet, who have no page to erase from",
  "state.db campaign_daily": "totals",
  "state.db cap_notices": "totals",
  "state.db sms_messages": SMS_LINE,
  "state.db sms_consent": SMS_LINE,
  "state.db sms_groups": SMS_LINE,
  "state.db sms_group_members": SMS_LINE,
  "state.db sms_conversations": SMS_LINE,
  "state.db sms_seen": SMS_LINE,
  "state.db sms_spend": SMS_LINE,
  "state.db sms_admitted": SMS_LINE,
  "state.db sms_held": SMS_LINE,
  "state.db credit_wallets": MONEY,
  "state.db credit_events": MONEY,
  "spend.db turns": "what the work cost, without a word of it",
  "spend.db spend_daily": "what the work cost, without a word of it",
  "spend.db compactions": "times only",
  "spend.db eval_runs": "nobody's",
  "spend.db eval_scores": "nobody's",
  "spend.db eval_meta": "nobody's",
  "alerts.db alerts": "what the operator was told of",
  "alerts.db alert_mutes": "nobody's",
  "announcements.db announcements": "said to everybody",
  "announcements.db deliveries": "which news they have had: numbers only",
  "model_stats.db model_outcomes": "which model worked, and the provider's words when it did not",
  "webchat.db open_turns": "the turn running now; it takes its own row away as it ends",
  "webchat.db welcomed": "that they were once told of the website, or they would be told again",
  "topics.db topics_sorted": "the time not to sort before (tested below)",
  "recall.sqlite rows": "tested below, with the words beside them",
  "recall.sqlite rows_fts": "tested below",
  "recall.sqlite rows_fts_refs": "tested below",
  "recall.sqlite watermarks": "how far the indexer has read; nobody's",
  "recall.sqlite watermark_strings": "nobody's",
};

/** Declared for the data folder, and not opened here. */
const NOT_OPENED: Record<string, string> = {
  "vector.db": "the index's earlier name; nothing writes it",
  "mirror.db": "the household's glass, which is nobody's conversation",
};

let world: ChatWorld;
let state: StateStore;
let prefs: GhostPrefsStore;
let index: VectorStore;
let peopleDir: string;
let closing: Array<{ close(): void }>;

beforeEach(() => {
  world = new ChatWorld({} as never);
  const dir = world.dataDir;
  peopleDir = join(world.dir, "people");
  mkdirSync(join(peopleDir, "archive"), { recursive: true });
  state = new StateStore(dir);
  prefs = new GhostPrefsStore(dir);
  index = new VectorStore(join(dir, "db", "recall.sqlite"));
  const site = world.deps.store.db;
  for (const Store of [SentFiles, PlainStore, ClosedStore, PastTurns, TaskStore]) new Store(site);
  recordModelOutcome({ dataDir: dir, kind: "image", model: "m", outcome: "failed" });
  closing = [state, prefs, index];
  for (const Store of [
    LearnedNames,
    GuestStore,
    SmsStore,
    CreditStore,
    SpendLedger,
    EvalStore,
    AlertStore,
    AnnouncementStore,
    CallStore,
    ErrandStore,
    IdeationStore,
    RefreshScriptStore,
    DataTriggerStore,
    ConnectionStore,
  ]) {
    closing.push(new Store(dir) as { close(): void });
  }
  world.chat(ALFA.chat, [ALFA.handle]);
  world.chat(BRAVO.chat, [BRAVO.handle]);
  world.chat(GROUP.chat, [ALFA.handle, BRAVO.handle]);
});
afterEach(() => {
  for (const s of closing) s.close();
  world.close();
});

const erase = (key = ALFA.key) =>
  eraseAll({
    sessionKey: key,
    config: world.deps.config,
    prefs,
    crons: world.deps.crons,
    state,
    chatDb: world.deps.chatDb,
    contacts: world.deps.contacts,
    peopleDir,
  });

const dbFile = (name: string) => join(world.dataDir, "db", name);
const withDb = <T>(name: string, use: (db: Database) => T): T => {
  const db = new Database(dbFile(name));
  db.exec("PRAGMA busy_timeout = 2000");
  try {
    return use(db);
  } finally {
    db.close();
  }
};

/** Every table there is, as "file table". What full-text search keeps for itself is its own. */
function tables(): string[] {
  const names = readdirSync(join(world.dataDir, "db")).filter((f) => !/-(wal|shm)$/.test(f));
  return names.flatMap((file) =>
    withDb(file, (db) =>
      db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((t) => t.name)
        .filter((t) => !t.startsWith("sqlite_") && !/^rows_fts_(?!refs$)/.test(t))
        .map((t) => `${file} ${t}`),
    ),
  );
}

/** A row of theirs: `own` says whose, and every other column holds their mark or a number. */
function seed(table: string, p: Someone, key: string, own: Row): void {
  const [file, name] = table.split(" ") as [string, string];
  withDb(file, (db) => {
    const columns = db
      .query<{ name: string; type: string; pk: number }, []>(`PRAGMA table_info(${name})`)
      .all();
    const n = [ALFA, BRAVO, GROUP].indexOf(p) * 2 + (key === p.key ? 1 : 2);
    const row = columns.map((c) => {
      if (c.name in own) return own[c.name] ?? null;
      if (c.type !== "TEXT") return n;
      return c.name.endsWith("_json") ? JSON.stringify(p.mark) : `${p.mark}-${c.name}-${n}`;
    });
    db.query(`INSERT INTO ${name} VALUES (${columns.map(() => "?").join(",")})`).run(...row);
  });
}

function seedAll(): void {
  for (const [table, own] of Object.entries(ERASED)) {
    for (const p of [ALFA, ...OTHERS]) {
      const alsoTask = !NEVER_A_TASKS.has(table) && byKeyOnly(own, p);
      for (const key of alsoTask ? [p.key, taskKey(p.key, TASK)] : [p.key]) {
        seed(table, p, key, own(p, key));
      }
    }
  }
}
/** Whether a row names the thread it is of, and not only the person. */
const byKeyOnly = (own: (p: Someone, key: string) => Row, p: Someone) =>
  JSON.stringify(own(p, "another")) !== JSON.stringify(own(p, p.key));

const all = (table: string): string[] => {
  const [file, name] = table.split(" ") as [string, string];
  return withDb(file, (db) =>
    db
      .query(`SELECT * FROM ${name}`)
      .all()
      .map((r) => JSON.stringify(r)),
  );
};
const isOf = (p: Someone) => (text: string) =>
  text.includes(p.mark) || new RegExp(`${p.key.replace(/[+;]/g, "\\$&")}(?!\\d)`).test(text);

test("every table is emptied of the person or named here with why it is not", async () => {
  expect(tables().sort()).toEqual([...Object.keys(ERASED), ...Object.keys(LEFT)].sort());
  const declared = DATA_LAYOUT.filter((e) => e.kind === "database").map((e) => e.name.slice(3));
  const opened = new Set(tables().map((t) => t.split(" ")[0]!));
  expect(declared.filter((f) => !opened.has(f)).sort()).toEqual(Object.keys(NOT_OPENED).sort());

  seedAll();
  const before = new Map(Object.keys(ERASED).map((t) => [t, all(t)]));
  for (const [table, rows] of before) {
    for (const p of [ALFA, ...OTHERS]) {
      expect(`${table} ${p.mark} ${rows.some(isOf(p))}`).toBe(`${table} ${p.mark} true`);
    }
  }
  const said = await erase();
  expect(said.detail.filter((d) => d.includes("failed"))).toEqual([]);
  // All at once, so that a failure names every table that was forgotten.
  const after = Object.fromEntries([...before.keys()].map((t) => [t, all(t)]));
  const others = [...before].map(([t, rows]) => [t, rows.filter((r) => !isOf(ALFA)(r))]);
  expect(after).toEqual(Object.fromEntries(others));
});

/** Every file in the made-up machine that is not a database: its path and what it holds. */
function files(dir = world.dir): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) for (const [k, v] of files(path)) out.set(k, v);
    else if (!/\.(db|sqlite)(-wal|-shm)?$/.test(name)) out.set(path, readFileSync(path, "utf8"));
  }
  return out;
}

function seedFiles(p: Someone): void {
  const put = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${p.mark} was here`);
  };
  const digits = p.handle.replace("+", "");
  for (const name of [`${digits}.md`, `${digits}.md.bak`, `${digits}.md.bak-20260101-ideas`]) {
    put(join(peopleDir, name));
    put(join(peopleDir, "archive", name));
  }
  const root = ensureSandbox(p.key, null);
  put(join(root, "agents", "ag_1", "result.md"));
  put(join(root, "received-files", "scan.pdf"));
  for (const key of [p.key, taskKey(p.key, TASK)]) {
    put(snapshotPathFor(world.dataDir, key));
    const hash = new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 16);
    put(join(world.dataDir, "state", "pending", `${hash}.jsonl`));
    seed("state.db sessions", p, key, {
      session_key: key,
      claude_session_id: `${p.mark}-thread`,
      session_backend: "codex",
      model_threads: `{"claude":"${p.mark}-other-thread"}`,
    });
  }
  put(newFileSlot(world.dataDir, p.key, "photo.jpg"));
  const src = join(root, "plan.pdf");
  put(src);
  shelveFile({ dataDir: world.dataDir, sessionKey: p.key, src, origin: "https://x.example.com" });
}

test("no file of theirs is left, nor any copy of one, and nobody else's is touched", async () => {
  loadPortalSecret(world.dataDir);
  for (const p of [ALFA, ...OTHERS]) seedFiles(p);
  const before = files();
  await erase();
  const after = files();
  const mine = (path: string, text: string) =>
    text.includes(ALFA.mark) || /15550100042(?!\d)/.test(path);
  // The list of shelves has everybody's link in it, and the links are kept.
  const links = join(shelfRoot(world.dataDir), "tokens.json");
  expect([...after].filter(([p, t]) => p !== links && mine(p, t)).map(([p]) => p)).toEqual([]);
  const alfaShelf = join(shelfRoot(world.dataDir), shelfToken(world.dataDir, ALFA.key));
  const kept = [...before].filter(([p, t]) => !mine(p, t) && !p.startsWith(alfaShelf));
  expect([...after].sort()).toEqual(kept.sort());
});

test("their link stays with nothing at it, and a wrong token empties nobody's shelf", async () => {
  for (const p of [ALFA, BRAVO]) seedFiles(p);
  const root = shelfRoot(world.dataDir);
  const get = (path: string) =>
    serveShelf(new Request(`https://x.example.com/shelf/${path}`), root)!;
  const token = shelfToken(world.dataDir, ALFA.key);
  expect(get(`${token}/plan.pdf`).status).toBe(200);
  expect((await erase()).detail).toContain("1 file at your link");
  expect(get(`${token}/plan.pdf`).status).toBe(404);
  const page = get(`${token}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).not.toContain("plan.pdf");

  const bravos = `${shelfToken(world.dataDir, BRAVO.key)}/plan.pdf`;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const wrong of ["", ".", "../shelf", 7]) {
      writeFileSync(join(root, "tokens.json"), JSON.stringify({ [ALFA.key]: wrong }));
      expect((await erase()).detail).toContain("files at your link: failed");
      expect(get(bravos).status).toBe(200);
    }
  } finally {
    quiet.mockRestore();
  }
});

test("the conversation's row stays without its model's threads, and its tasks' rows go", async () => {
  for (const p of [ALFA, BRAVO]) seedFiles(p);
  const theirs = state.getSession(BRAVO.key);
  await erase();
  expect(state.getSession(ALFA.key)).toMatchObject({ claudeSessionId: null, modelThreads: null });
  expect(state.getSession(taskKey(ALFA.key, TASK))).toBeNull();
  expect(state.getSession(BRAVO.key)).toEqual(theirs);
  expect(state.getSession(taskKey(BRAVO.key, TASK))).not.toBeNull();
});

test("topics are not made again from what was said before", async () => {
  const { topics } = world.deps;
  const found = { id: null, title: "Taxes", summary: "s", area: "a", state: "open" as const };
  const sorted = [{ ...found, facts: [], day: null, next: null, spans: [[1, 2]] }];
  topics.keep(ALFA.key, sorted as never, { throughMs: 2, caughtUp: false });
  const at = Date.now();
  await erase();
  expect(topics.progress(ALFA.key)?.caughtUp).toBe(true);
  expect(topics.progress(ALFA.key)!.throughMs).toBeGreaterThanOrEqual(at);
  // A pass of the daemon's that was reading meanwhile comes too late.
  topics.keep(ALFA.key, sorted as never, { throughMs: 3, caughtUp: false });
  expect(all("topics.db topics")).toEqual([]);
  expect(topics.progress(ALFA.key)!.throughMs).toBeGreaterThanOrEqual(at);
});

test("what they asked of others goes; what others asked of them, and a call in another's chat, stay", async () => {
  const theirs = { originator_session: BRAVO.key, target_session: ALFA.key };
  seed("errands.db errands", BRAVO, BRAVO.key, theirs);
  seed("calls.db calls", BRAVO, BRAVO.key, {
    id: "call-bravo",
    session_key: BRAVO.key,
    requested_by: ALFA.key,
    reason: "alfa wanted to know",
  });
  seed("calls.db utterances", BRAVO, BRAVO.key, { call_id: "call-bravo" });
  const errands = all("errands.db errands");
  const said = all("calls.db utterances");
  await erase();
  expect(all("errands.db errands")).toEqual(errands);
  expect(all("calls.db utterances")).toEqual(said);
  const call = JSON.parse(all("calls.db calls")[0]!);
  expect(call).toMatchObject({ id: "call-bravo", requested_by: null, reason: null });
});

test("what is said in a call that was erased as it ran is not kept, and breaks nothing", async () => {
  const calls = new CallStore(world.dataDir);
  closing.push(calls);
  for (const p of [ALFA, BRAVO]) {
    seed("calls.db calls", p, p.key, { id: `call-${p.mark}`, session_key: p.key, ended_at: null });
  }
  await erase();
  for (const p of [ALFA, BRAVO]) {
    calls.addUtterance(`call-${p.mark}`, { speaker: "caller", text: p.mark, atMs: 1, heard: true });
    calls.markEnded(`call-${p.mark}`, 2, "hung up");
  }
  expect(calls.utterances("call-alfa")).toEqual([]);
  expect(calls.utterances("call-bravo")).toHaveLength(1);
});

/** Something running in a process group of its own, as a runner is. */
function runner(script: string, dir = world.dir): number {
  const child = spawn("sh", ["-c", script], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child.pid!;
}
const isAlive = (pid: number) => {
  try {
    return process.kill(-pid, 0);
  } catch {
    return false;
  }
};
const until = async (is: () => boolean) => {
  for (let i = 0; i < 200 && !is(); i++) await Bun.sleep(10);
};
const WAIT = "while :; do sleep 0.02; done";

test("their agent and job are stopped before the files go, and another's run on", async () => {
  const { agents, bgJobs } = world.deps;
  const work = (p: Someone) => {
    const folder = join(ensureSandbox(p.key, null), "agents", `ag-${p.mark}`);
    mkdirSync(folder, { recursive: true });
    const ready = join(world.dir, `ready-${p.mark}`);
    // Like the real one, it writes what it had as it is stopped, and takes a moment over it.
    const last = `trap 'sleep 0.2; mkdir -p "${folder}"; echo ${p.mark} > "${folder}/result.md"; exit' TERM`;
    const agent = runner(`${last}; touch "${ready}"; ${WAIT}`);
    const job = runner(WAIT);
    const at = { sandbox_path: folder, pid: agent, status: "running", id: `ag-${p.mark}` };
    seed("agents.db agents", p, p.key, { ...at, parent_session_key: taskKey(p.key, TASK) });
    seed("bg_jobs.db bg_jobs", p, p.key, { session_key: p.key, pid: job, status: "running" });
    return { folder, ready, pids: [agent, job] };
  };
  const mine = work(ALFA);
  const theirs = work(BRAVO);
  try {
    await until(() => existsSync(mine.ready) && existsSync(theirs.ready));
    await erase();
    expect(mine.pids.map(isAlive)).toEqual([false, false]);
    expect(existsSync(mine.folder)).toBe(false);
    expect(theirs.pids.map(isAlive)).toEqual([true, true]);
    expect(agents.get("ag-bravo")?.status).toBe("running");
    expect(bgJobs.listForSession(BRAVO.key)).toHaveLength(1);
  } finally {
    for (const pid of [...mine.pids, ...theirs.pids])
      if (isAlive(pid)) process.kill(-pid, "SIGKILL");
  }
});

test("an agent's own jobs go with it, and a job that is over is not stopped by its old number", async () => {
  // The number of a process that ended is given to another one sooner or later.
  const another = runner(WAIT);
  try {
    for (const p of [ALFA, BRAVO]) {
      const id = `ag-${p.mark}`;
      const over = { status: "done", pid: another };
      seed("agents.db agents", p, p.key, { ...over, id, parent_session_key: p.key });
      for (const key of [p.key, `agent:${id}`]) {
        seed("bg_jobs.db bg_jobs", p, key, { ...over, session_key: key });
      }
      seed("cron.db jobs", p, `agent:${id}`, { session_key: `agent:${id}` });
    }
    await erase();
    expect(isAlive(another)).toBe(true);
    for (const table of ["agents.db agents", "bg_jobs.db bg_jobs", "cron.db jobs"]) {
      expect(all(table).filter((r) => r.includes(ALFA.mark))).toEqual([]);
    }
    expect(all("bg_jobs.db bg_jobs")).toHaveLength(2);
    expect(all("cron.db jobs")).toHaveLength(1);
  } finally {
    process.kill(-another, "SIGKILL");
  }
});

test("one that will not stop when asked is made to", async () => {
  const pid = runner(`trap '' TERM; touch deaf; ${WAIT}`);
  await until(() => existsSync(join(world.dir, "deaf")));
  await stop([pid, null, undefined, 0], 100);
  await until(() => !isAlive(pid));
  expect(isAlive(pid)).toBe(false);
});

test("a folder is not removed because a row says it is an agent's", async () => {
  const theirs = join(ensureSandbox(BRAVO.key, null), "agents", "ag-bravo");
  mkdirSync(theirs, { recursive: true });
  for (const [id, path] of [
    ["ag-alfa", theirs],
    ["agents", dirname(theirs)],
  ] as const) {
    seed("agents.db agents", ALFA, ALFA.key, {
      id,
      parent_session_key: ALFA.key,
      sandbox_path: path,
      status: "done",
    });
    withDb("agents.db", (db) => db.exec("DELETE FROM jobs"));
    await erase();
    expect(existsSync(theirs)).toBe(true);
  }
});

test("a store that fails says so and does not stop the ones after it; one that was never there is not made", async () => {
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    seedAll();
    closing.pop()!.close();
    rmSync(dbFile("connections.db"), { force: true });
    writeFileSync(dbFile("errands.db"), "not a database at all, by any reading of it");
    for (const end of ["-wal", "-shm"]) rmSync(`${dbFile("errands.db")}${end}`, { force: true });
    rmSync(dbFile("recall.sqlite"));
    const { detail } = await erase();
    expect(detail.filter((d) => d.includes("failed"))).toEqual([
      "errands: failed",
      "search index: failed",
    ]);
    for (const table of ["calls.db calls", "topics.db topics", "cron.db jobs"]) {
      expect(all(table).filter(isOf(ALFA))).toEqual([]);
    }
    expect(existsSync(dbFile("connections.db"))).toBe(false);
    expect(existsSync(dbFile("recall.sqlite"))).toBe(false);
  } finally {
    quiet.mockRestore();
  }
});

test("what an erase leaves is said wherever it is confirmed, in the same words", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
  const said = (source: string) => /const STAYS =\s*"([^"]+)"/.exec(source)?.[1];
  const page = read("dashboard/user-web/src/pages/Privacy.tsx");
  const plain = read("dashboard/server/views/portalPage.ts");
  expect(said(page)).toContain("record of past turns");
  expect(said(plain)).toBe(said(page));
  expect(page).toMatch(/title="Erase everything for this chat\?"\s*body=\{`[^`]*\$\{STAYS\}`\}/);
  expect(plain).toMatch(/prompt\(\$\{JSON\.stringify\(`[^`]*\$\{STAYS\}`\)\}/);
});

test("a key that names nobody erases nothing", async () => {
  seedAll();
  const before = all("cron.db jobs");
  await expect(erase("imessage:dm:")).rejects.toThrow("needs a conversation");
  expect(all("cron.db jobs")).toEqual(before);
});
