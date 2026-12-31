/**
 * A block switches everything off for one person and destroys nothing.
 *
 * The first half drives each place everything of a kind passes: refused or
 * held while they are blocked, as it was once they are not. The second half
 * holds that nothing goes round those places, so that a feature added later
 * is covered without anybody thinking of it (src/sessions/blocked.ts).
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { pageOwner } from "../dashboard/server/services/pageOwner.ts";
import { watchBlocked } from "../src/boot/blocked-watch.ts";
import { CallPolicy } from "../src/calls/policy.ts";
import { SessionPipeline, leftUnanswered } from "../src/channels/pipeline.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { gateInbound } from "../src/gating/allowlist.ts";
import { isPermanentSendError, isTransient } from "../src/imessage/actions/classify.ts";
import { describeError } from "../src/imessage/actions/classify.ts";
import { runOp } from "../src/imessage/bridge/ops.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { formatHistoryLines } from "../src/imessage/history-format.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { runModel } from "../src/model/runner.ts";
import { sandboxDir } from "../src/persona/sandbox.ts";
import { b64urlEncode } from "../src/portal/token.ts";
import { loadUnansweredInbound } from "../src/recovery/turn.ts";
import { RefreshWatcher } from "../src/refresh/runner.ts";
import { RefreshScriptStore } from "../src/refresh/store.ts";
import { relay } from "../src/relay/relay.ts";
import { fireJob } from "../src/scheduler/fire.ts";
import { leaveItNote, wasBlockedWhen } from "../src/sessions/blocked-before.ts";
import {
  BlockedRecipientError,
  blockForTest,
  closedToBlocked,
  isBlocked,
  nobodysPages,
} from "../src/sessions/blocked.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { shelfOwner, shelfToken } from "../src/shelf/shelf.ts";
import { createSmsSender } from "../src/sms/sender.ts";
import { DataTriggerStore } from "../src/triggers/store.ts";
import { withAccessLog } from "../src/util/access-log.ts";
import { lookAgainForTest } from "../src/util/live-file.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";
import { onItsOwnClock } from "./helpers/clock.ts";

const REPO = join(import.meta.dir, "..");
const SAM = "+15550100009";
const SAM_EMAIL = "sam@example.com";
const ROBIN = "+15550100010";
const dm = (handle: string) => `imessage:dm:${handle}`;
const GROUP = "any;+;chat5550100";
const contacts = [{ name: "Sam", handles: [SAM, SAM_EMAIL] }];

const root = mkdtempSync(join(tmpdir(), "blocked-"));
let dataDir: string;
let n = 0;
const block = () => blockForTest({ blocked: [SAM], contacts, dataDir });
const unblock = () => blockForTest({ blocked: [], contacts, dataDir });

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  mkdirSync(join(dataDir, "run"), { recursive: true });
  unblock();
});
afterEach(() => blockForTest(null));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = () =>
  ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: { names: ["edmund"] },
    security: { open_dm_allowlist: true, open_group_allowlist: true },
    sms: { from: "+15550100001" },
    outbound: { mode: "*" },
    facetime: { allow: [SAM, ROBIN] },
    paths: { data_dir: dataDir },
  });

const message = (over: Partial<InboundMessage> = {}): InboundMessage => ({
  rowId: 1,
  msgGuid: "g",
  chatIdentifier: SAM,
  chatGuid: `any;-;${SAM}`,
  isGroup: false,
  fromHandle: SAM,
  fromMe: false,
  text: "edmund, hey",
  timestampMs: Date.now(),
  attachments: [],
  attachmentTranscripts: {},
  service: "iMessage",
  replyToGuid: null,
  ...over,
});

describe("who is blocked", () => {
  test("a person, by whatever a caller has for them", () => {
    block();
    for (const who of [
      SAM,
      "+1 (555) 010-0009",
      "Sam@Example.com",
      dm(SAM),
      `${dm(SAM)}#task:t1`,
      `sms:dm:${SAM}`,
      `sms:${SAM}`,
      `any;-;${SAM}`,
      `iMessage;-;${SAM_EMAIL}`,
    ]) {
      expect([who, isBlocked(who)]).toEqual([who, true]);
    }
    for (const who of [
      ROBIN,
      dm(ROBIN),
      GROUP,
      `imessage:group:${GROUP}`,
      "sms:group:CH1",
      "",
      null,
    ])
      expect([who, isBlocked(who)]).toEqual([who, false]);
  });

  test("a number written without its country code is still that person", () => {
    for (const written of ["(555) 010-0009", "1 555 010 0009", "555-010-0009"]) {
      blockForTest({ blocked: [written] });
      expect([written, isBlocked(SAM)]).toEqual([written, true]);
    }
  });

  test("the file is followed as it changes, and a broken one lets nobody back in", () => {
    const path = join(dataDir, "config.toml");
    const was = process.env.EDMUND_CONFIG_PATH;
    const say = (text: string) => {
      writeFileSync(path, text);
      lookAgainForTest();
    };
    blockForTest(null);
    process.env.EDMUND_CONFIG_PATH = path;
    try {
      const others = '[self]\nhandles = []\n[identity]\nnames = ["edmund"]\n';
      say(`${others}[allowlist]\nblocked = []\n`);
      expect(isBlocked(SAM)).toBe(false);
      say(`${others}[allowlist]\nblocked = ["${SAM}"]\n`);
      expect(isBlocked(SAM)).toBe(true);
      say(`${others}[allowlist\nblocked = `);
      expect(isBlocked(SAM)).toBe(true);
      say(`${others}[allowlist]\nblocked = [ ]\n`);
      expect(isBlocked(SAM)).toBe(false);
    } finally {
      if (was === undefined) Reflect.deleteProperty(process.env, "EDMUND_CONFIG_PATH");
      else process.env.EDMUND_CONFIG_PATH = was;
      lookAgainForTest();
    }
  });
});

describe("while blocked, and after", () => {
  test("a message is let in by nothing, in a DM or a group, and the group goes on", () => {
    const inGroup = { isGroup: true, chatGuid: GROUP, chatIdentifier: "chat5550100" };
    block();
    const refused = { allow: false, reason: "blocked" } as const;
    expect(gateInbound(message(), config())).toEqual(refused);
    expect(gateInbound(message(inGroup), config())).toEqual(refused);
    expect(gateInbound(message({ ...inGroup, fromHandle: ROBIN }), config()).allow).toBe(true);
    unblock();
    expect(gateInbound(message(), config()).allow).toBe(true);
    expect(gateInbound(message(inGroup), config()).allow).toBe(true);
  });

  test(
    "a channel with no gate of its own reaches no turn",
    onItsOwnClock(async () => {
      const ran: string[] = [];
      const pipeline = new SessionPipeline({
        debounceMs: 1,
        maxMs: 2,
        locks: new SessionLocks(),
        handler: async (key) => void ran.push(key),
      });
      block();
      pipeline.enqueue(`sms:dm:${SAM}`, message());
      pipeline.enqueue("sms:group:CH1", message());
      pipeline.enqueue(dm(ROBIN), message({ fromHandle: ROBIN }));
      await Bun.sleep(30);
      expect(ran).toEqual([dm(ROBIN)]);
      expect(leftUnanswered(dm(SAM), message({ fromHandle: ROBIN }))).toBe(true);
      unblock();
      pipeline.enqueue(`sms:dm:${SAM}`, message());
      await Bun.sleep(30);
      expect(ran).toEqual([dm(ROBIN), `sms:dm:${SAM}`]);
    }),
  );

  test("no turn starts, whatever asks for one", async () => {
    block();
    const untouched = new Proxy({} as StateStore, {
      get: () => {
        throw new Error("the turn went further than the refusal");
      },
    });
    const input = { sessionKey: dm(SAM), envelope: "hello" } as Parameters<typeof runModel>[0];
    expect(await runModel(input, config(), untouched)).toMatchObject({ ok: false });
  });

  test("a job is held as it is, and is due again after", async () => {
    const crons = new CronStore(dataDir);
    const once = (handle: string, ago: number) =>
      crons.create({
        sessionKey: dm(handle),
        systemEvent: "Reminder",
        schedule: { kind: "once", atMs: Date.now() - ago },
      });
    const sams = once(SAM, 5_000);
    const robins = once(ROBIN, 1_000);
    expect(crons.nextDue()?.id).toBe(sams.id);
    block();
    expect(crons.nextDue()?.id).toBe(robins.id);
    expect(crons.listActive(dm(SAM)).map((j) => j.id)).toEqual([sams.id]);

    // One already handed on when the block came goes back where it was.
    crons.claimFire(sams, Date.now());
    const never = {} as never;
    await fireJob(sams, {
      config: config(),
      state: never,
      echoes: never,
      alert: never,
      locks: never,
      crons,
      ghostPrefs: never,
      recentThread: () => ({ participants: [], lines: [] }),
      run: () => Promise.reject(new Error("a turn ran")),
    });
    expect(crons.nextDue()?.id).toBe(robins.id);
    unblock();
    expect(crons.nextDue()?.id).toBe(sams.id);
    crons.close();
  });

  test("a queued reply and an unanswered message wait, and nobody is told", () => {
    const state = new StateStore(dataDir);
    const now = Date.now();
    for (const handle of [SAM, ROBIN]) {
      state.upsertSession({
        sessionKey: dm(handle),
        claudeSessionId: null,
        chatGuid: `any;-;${handle}`,
        isGroup: 0,
        lastInboundMs: now - 60_000,
        lastOutboundMs: 0,
      });
      state.putOutbox({
        sessionKey: dm(handle),
        replyText: "here it is",
        chatGuid: `any;-;${handle}`,
        isGroup: 0,
        service: "iMessage",
        nowMs: now,
      });
    }
    const listed = () => [
      state
        .listOutbox()
        .map((o) => o.sessionKey)
        .sort(),
      state
        .listSessionsNeedingRecovery(now)
        .map((s) => s.sessionKey)
        .sort(),
    ];
    const both = [dm(SAM), dm(ROBIN)].sort();
    expect(listed()).toEqual([both, both]);
    block();
    expect(listed()).toEqual([[dm(ROBIN)], [dm(ROBIN)]]);
    unblock();
    expect(listed()).toEqual([both, both]);
    state.close();
  });

  test("a watch and a refresh script stay armed and are not run", async () => {
    const triggers = new DataTriggerStore(dataDir);
    triggers.create({
      sessionKey: dm(SAM),
      name: "t",
      brief: "b",
      source: { kind: "url", url: "https://status.example/" },
      predicate: "return false",
      oneShot: false,
      checkIntervalMs: 60_000,
      cooldownMs: 0,
      expiresMs: null,
    });
    const scripts = new RefreshScriptStore(dataDir);
    scripts.create({
      sessionKey: dm(SAM),
      name: "r",
      brief: "b",
      script: "return 1",
      applyKind: "mirror_content",
      intervalMs: 60_000,
    });
    let applied = 0;
    const watcher = new RefreshWatcher({
      store: scripts,
      isBlocked,
      intervalMs: 999_999,
      apply: async () => {
        applied++;
        return { ok: true, summary: "" };
      },
    });
    block();
    await watcher.tick();
    expect([triggers.listArmed().length, applied]).toEqual([0, 0]);
    unblock();
    await watcher.tick();
    expect([triggers.listArmed().length, applied]).toEqual([1, 1]);
  });

  test("nothing on Messages reaches them, not a bubble or a tapback, and the message is kept", async () => {
    const did: string[] = [];
    const bridge = new Proxy(
      {},
      {
        get: (_t, name: string) =>
          name === "group"
            ? {
                addMembers: async () => void did.push("add"),
                removeMembers: async () => void did.push("remove"),
              }
            : async () => void did.push(name),
      },
    ) as Parameters<typeof runOp>[0];
    const run = (op: string, args: object) =>
      runOp(bridge, op as "send", args as never).then(
        () => "done",
        (err) => describeError(err),
      );
    const theirs: [string, object][] = [
      ["send", { chat: `any;-;${SAM}`, text: "hi" }],
      ["send", { chat: SAM_EMAIL, text: "hi" }],
      ["typing", { chat: `any;-;${SAM}`, on: true }],
      ["tapback", { chat: SAM }],
      ["markRead", { chat: SAM }],
      ["createChat", { handles: [ROBIN, SAM] }],
      ["groupAddMembers", { chat: GROUP, members: [SAM] }],
    ];
    block();
    for (const [op, args] of theirs) {
      const said = await run(op, args);
      expect([op, said.startsWith(BlockedRecipientError.name)]).toEqual([op, true]);
      expect(isPermanentSendError(said)).toBe(false);
    }
    expect(isTransient(new BlockedRecipientError())).toBe(false);
    expect(did).toEqual([]);
    for (const [op, args] of [
      ["send", { chat: GROUP, text: "hi" }],
      ["send", { chat: ROBIN, text: "hi" }],
      ["groupRemoveMembers", { chat: GROUP, members: [SAM] }],
    ] as const) {
      expect(await run(op, args)).toBe("done");
    }
    unblock();
    for (const [op, args] of theirs) expect([op, await run(op, args)]).toEqual([op, "done"]);
  });

  test("no text message or picture goes out, but the carrier's own answers do", async () => {
    const asked: string[] = [];
    const sender = createSmsSender({
      config: config(),
      creds: { accountSid: "AC0", keySid: "AC0", keySecret: "x" },
      ownNumber: "+15550100001",
      dataDir,
    });
    const text = (system?: boolean) =>
      sender.deliver({ chatGuid: `sms:${SAM}`, isGroup: false, text: "hi", system });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      asked.push(String(url));
      return Response.json({ sid: "SM1" });
    }) as typeof fetch;
    try {
      block();
      const refused = await text();
      expect([refused.sent, asked.length]).toEqual([0, 0]);
      expect(isPermanentSendError(refused.errors[0]!)).toBe(false);
      const media = await sender.deliverMedia({ chatGuid: `sms:${SAM}`, path: "/nonexistent" });
      expect(media.ok ? "" : media.error).toContain(BlockedRecipientError.name);
      await text(true);
      expect(asked.length).toBe(1);
      unblock();
      await text();
      expect(asked.length).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
      sender.store.close();
    }
  });

  test("they are not called, answered or passed a message, and the asker is told not to say why", () => {
    const policy = new CallPolicy(config(), new ContactBook(contacts));
    const call = (handle: string) => policy.permits({ kind: "person", handle }).allowed;
    const crons = new CronStore(dataDir);
    const pass = () => {
      const db = emptyChatDb();
      const w = new Database(db.path);
      w.exec(`INSERT INTO handle (id, service) VALUES ('${SAM}', 'iMessage')`);
      w.close();
      const state = new StateStore(dataDir);
      const said = relay(
        {
          message: "hello",
          isGroupChat: false,
          phoneNumber: SAM,
          inboundDepth: 0,
          originatorDisplayName: "Robin",
        } as Parameters<typeof relay>[0],
        {
          config: config(),
          chatDb: new ChatDb(db.path),
          contacts: new ContactBook(contacts),
          state,
          crons,
        },
      );
      state.close();
      db.cleanup();
      return said;
    };
    block();
    expect([call(SAM), call(SAM_EMAIL), call(ROBIN)]).toEqual([false, false, true]);
    const said = pass();
    expect(said.ok ? "" : said.error).toContain("never why");
    expect(crons.listActive(dm(SAM))).toEqual([]);
    unblock();
    expect(call(SAM)).toBe(true);
    expect(pass().ok).toBe(true);
    crons.close();
  });

  test("a turn that is running for them is stopped, and nobody else's", () => {
    const sams = new AbortController();
    const robins = new AbortController();
    const watch = watchBlocked(
      dataDir,
      new Map([
        [`${dm(SAM)}#task:1`, sams],
        [dm(ROBIN), robins],
      ]),
    );
    try {
      expect(sams.signal.aborted).toBe(false);
      block();
      watch.look();
      expect([sams.signal.aborted, robins.signal.aborted]).toEqual([true, false]);
    } finally {
      watch.stop();
    }
  });
});

describe("their pages", () => {
  const answer = async (closed: (url: URL) => boolean, path: string) => {
    const serve = withAccessLog({ name: "test", closed }, () => new Response("the page"));
    const res = await serve(new Request(`https://pages.example${path}`), undefined);
    return `${res.status} ${await res.text()}`;
  };

  test("are not there, as if they never were, and then are again", async () => {
    const closed = closedToBlocked((url) => (url.pathname === "/hers" ? dm(SAM) : null));
    expect(await answer(closed, "/hers")).toBe("200 the page");
    block();
    expect(await answer(closed, "/hers")).toBe("404 Not found");
    expect(await answer(closed, "/anybodys")).toBe("200 the page");
    unblock();
    expect(await answer(closed, "/hers")).toBe("200 the page");
  });

  test("one that is shared stays up while anybody it belongs to is not blocked", () => {
    const at = new URL("https://pages.example/");
    const closed = (...owners: string[]) => closedToBlocked(() => owners)(at);
    block();
    expect(closed(dm(SAM), dm(ROBIN))).toBe(false);
    expect(closed(dm(SAM), `imessage:group:${GROUP}`)).toBe(false);
    expect(closed(dm(SAM), dm(SAM_EMAIL))).toBe(true);
    expect(closed()).toBe(false);
    expect(nobodysPages("a test")(at)).toBe(false);
  });

  test("are known by their address: a portal, a sign-in and a shelf", () => {
    const ownerOf = pageOwner({
      get: (id: string) => (id === "c1" ? ({ sessionKey: dm(SAM) } as never) : null),
      flowOwner: (state: string) => (state === "s1" ? dm(SAM) : null),
    });
    const at = (path: string) => ownerOf(new URL(`https://pages.example${path}`)) || null;
    expect(at(`/u/${b64urlEncode(dm(SAM))}/token/cron/create`)).toBe(dm(SAM));
    expect(at("/connect/c1/go")).toBe(dm(SAM));
    expect(at("/connect/callback?state=s1&code=x")).toBe(dm(SAM));
    expect([at("/connect/c2"), at("/pay/stripe"), at("/")]).toEqual([null, null, null]);
    const token = shelfToken(dataDir, dm(SAM));
    expect(shelfOwner(join(dataDir, "shelf"), token)).toBe(dm(SAM));
    expect(shelfOwner(join(dataDir, "shelf"), "0".repeat(32))).toBeNull();
  });

  test("a quick share closes while it runs, and opens again at the same link", async () => {
    const page = join(sandboxDir(dm(SAM)), "share");
    mkdirSync(page, { recursive: true });
    writeFileSync(join(page, "index.html"), "<html><body>the share</body></html>");
    const start = (extra: Record<string, string>) =>
      Bun.spawn(
        ["python3", join(REPO, "skills/instant-share/scripts/secure_server.py"), page, "0", "5"],
        {
          env: {
            ...process.env,
            EDMUND_DATA_DIR: dataDir,
            INSTANT_SHARE_CONFIG_DIR: join(dataDir, "share"),
            INSTANT_SHARE_TOKEN: "k",
            ...extra,
          },
          stdout: "pipe",
          stderr: "ignore",
        },
      );
    const portOf = async (share: ReturnType<typeof start>) => {
      let said = "";
      for await (const chunk of share.stdout) {
        said += new TextDecoder().decode(chunk);
        const port = said.match(/(?:PORT|READY)\D*(\d{4,5})/i)?.[1];
        if (port) return port;
      }
      throw new Error(`the share did not start: ${said}`);
    };
    mkdirSync(join(dataDir, "share"), { recursive: true });
    const share = start({});
    const household = start({ INSTANT_SHARE_OWNER_CHECKED: "1" });
    const watch = watchBlocked(dataDir, new Map());
    try {
      const [mine, ours] = await Promise.all([portOf(share), portOf(household)]);
      const get = async (port: string, method = "GET") =>
        (await fetch(`http://127.0.0.1:${port}/?key=k`, { method })).status;
      expect([await get(mine), await get(ours)]).toEqual([200, 200]);
      block();
      watch.look();
      expect([await get(mine), await get(mine, "POST"), await get(ours)]).toEqual([404, 404, 200]);
      unblock();
      watch.look();
      expect(await get(mine)).toBe(200);
    } finally {
      watch.stop();
      share.kill();
      household.kill();
    }
  });
});

describe("once unblocked, he leaves it alone", () => {
  /** Blocked, wrote, let back in, wrote again: what the thread holds afterwards. */
  function aBlockThatEnded() {
    const watch = watchBlocked(dataDir, new Map());
    block();
    watch.look();
    lookAgainForTest();
    // Clear of both ends: chat.db's times lose a millisecond on the way in.
    Bun.sleepSync(5);
    const during = Date.now();
    Bun.sleepSync(5);
    unblock();
    watch.look();
    watch.stop();
    lookAgainForTest();
    Bun.sleepSync(5);
    return { during, after: Date.now() };
  }

  test("what was written meanwhile is not answered by a catch-up or a recovery, and what comes after is", () => {
    const { during, after } = aBlockThatEnded();
    expect(isBlocked(SAM)).toBe(false);
    const at = (timestampMs: number) => gateInbound(message({ timestampMs }), config()).allow;
    expect([at(during - 60_000), at(during), at(after)]).toEqual([true, false, true]);

    const db = emptyChatDb();
    const w = new Database(db.path);
    // Columns of the real file that the recovery query reads and the helper leaves out.
    for (const [table, column] of [
      ["chat", "style INTEGER"],
      ["message", "item_type INTEGER"],
    ]) {
      try {
        w.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      } catch {}
    }
    w.exec(`INSERT INTO chat (ROWID, guid, chat_identifier) VALUES (1, 'any;-;${SAM}', '${SAM}')`);
    w.exec(`INSERT INTO handle (ROWID, id, service) VALUES (1, '${SAM}', 'iMessage')`);
    for (const [i, ms] of [during, after].entries()) {
      const date = (ms - 978_307_200_000) * 1_000_000;
      w.exec(
        `INSERT INTO message (ROWID, guid, text, handle_id, is_from_me, date) VALUES (${i + 1}, 'G${i}', 'm${i}', 1, 0, ${date})`,
      );
      w.exec(`INSERT INTO chat_message_join VALUES (1, ${i + 1})`);
    }
    w.close();
    const owed = loadUnansweredInbound(new ChatDb(db.path), `any;-;${SAM}`, 0);
    db.cleanup();
    expect(owed.map((m) => m.text)).toEqual(["m1"]);
  });

  test("wherever the thread is shown those lines say to leave them, and the turns say it for two weeks", () => {
    const { during, after } = aBlockThatEnded();
    const line = (timestampMs: number, text: string, fromHandle = SAM) => ({
      rowId: 1,
      timestampMs,
      fromHandle,
      fromMe: false,
      text,
      isTapback: false,
      tapbackTargetIsMe: false,
      tapbackTargetHandle: "",
    });
    const shown = formatHistoryLines(
      [line(during, "hello??"), line(during, "hi", ROBIN), line(after, "you there")],
      new ContactBook(contacts),
    );
    expect(shown.map((l) => l.includes("left unanswered"))).toEqual([true, false, false]);

    const note = leaveItNote(`${dm(SAM)}#task:1`)!;
    expect(note).toContain("Give no reason");
    expect(note).toContain("do not look into it");
    // What he is not told he cannot let slip.
    expect(`${note}${shown.join("")}`).not.toMatch(/block|ban|operator|allowlist/i);
    expect(leaveItNote(dm(ROBIN))).toBeNull();
    expect(leaveItNote(dm(SAM), Date.now() + 15 * 24 * 3_600_000)).toBeNull();
    // The line keeps its mark for good.
    expect(wasBlockedWhen(SAM_EMAIL, during)).toBe(true);
  });

  test("every turn of that conversation carries the note, whatever started it", () => {
    const source = readFileSync(join(REPO, "src/model/runner.ts"), "utf8");
    const turn = source.slice(source.indexOf("export async function runModel("));
    expect(turn.indexOf("leaveItNote(rawInput.sessionKey)")).toBeGreaterThan(0);
    expect(turn.indexOf("leaveItNote(rawInput.sessionKey)")).toBeLessThan(
      turn.indexOf("noteScreenTurn("),
    );
  });

  test("a restart in the middle of a block forgets nothing", () => {
    block();
    watchBlocked(dataDir, new Map()).stop();
    const during = Date.now();
    Bun.sleepSync(5);
    // The daemon is down while they are let back in, and starts afterwards.
    unblock();
    lookAgainForTest();
    watchBlocked(dataDir, new Map()).stop();
    lookAgainForTest();
    expect([wasBlockedWhen(SAM, during), wasBlockedWhen(SAM, Date.now() + 1)]).toEqual([
      true,
      false,
    ]);
    const kept = JSON.parse(readFileSync(join(dataDir, "state/blocked-periods.json"), "utf8"));
    expect(kept.length).toBe(2); // Sam's number and address
  });
});

/** Every source file that runs in a service, by its path from the top. */
function sources(): [string, string][] {
  const out: [string, string][] = [];
  for (const dir of ["src", "integrations", "dashboard/server", "scripts", "cli"]) {
    for (const file of new Glob("**/*.ts").scanSync(join(REPO, dir))) {
      if (/(^|\/)(node_modules|tests?|dist)\//.test(file)) continue;
      out.push([`${dir}/${file}`, readFileSync(join(REPO, dir, file), "utf8")]);
    }
  }
  return out;
}
const filesWith = (pattern: RegExp) =>
  sources()
    .filter(([, text]) => pattern.test(text))
    .map(([path]) => path)
    .sort();

describe("nothing goes round it", () => {
  test("the list is read in one place, so there is one answer to who is on it", () => {
    expect(
      filesWith(/allowlist\??\.blocked|\{[^}]*\bblocked\b[^}]*\}\s*=\s*\w*\.?allowlist/),
    ).toEqual(["src/sessions/blocked.ts"]);
  });

  test("every server says whose its pages are", () => {
    /** Servers that show nobody a page, and why. A new one belongs here only with a reason as good. */
    const NOT_PAGES: Record<string, string> = {
      "integrations/printer/scripts/camera-host.ts":
        "serves only the tokens the printer hands it, which leaves out who is blocked",
      "integrations/wrapped/src/research.ts": "a tool server for one background run, on loopback",
      "scripts/chip-in-tune.ts":
        "the operator's own labelling page, on loopback, while they have the script running",
      "scripts/webchat-demo.ts": "a demo with made-up people",
      "src/agents/job-card.ts":
        "shows a link's picture to the browser that takes it, on loopback, for a second",
      "src/ideation/page-check.ts":
        "shows a page to the check that reads it before it is published",
      "src/memory/recall-socket.ts": "a unix socket between the harness's own processes",
      "src/watch/server.ts": "the workers' hooks call it, on loopback with a key",
      "integrations/mirror/src/quick-tools.ts":
        "a tool server for the mirror's quick model, on loopback with a key",
    };
    const serving = filesWith(/Bun\.serve\(/);
    expect(serving.filter((path) => path in NOT_PAGES)).toEqual(Object.keys(NOT_PAGES).sort());
    for (const path of serving) {
      if (path in NOT_PAGES) continue;
      const text = readFileSync(join(REPO, path), "utf8");
      const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
      expect([path, count(/withAccessLog\(/g)]).toEqual([path, count(/Bun\.serve\(/g)]);
      expect([path, /closedToBlocked\(|nobodysPages\(/.test(text)]).toEqual([path, true]);
    }
  });

  test("the camera's list of open pages leaves out who is blocked", () => {
    const text = readFileSync(join(REPO, "integrations/printer/src/runtime.ts"), "utf8");
    const publish = text.slice(text.indexOf("publishLiveTokens(): void {"));
    expect(publish.slice(0, publish.indexOf("writeLiveTokens("))).toContain(
      "!isBlocked(j.originSession)",
    );
  });

  test("Messages and the text line are each reached through the one place that asks", () => {
    expect(filesWith(/from "imcore-bridge"/).filter((p) => !p.startsWith("src/imessage/"))).toEqual(
      [],
    );
    expect(filesWith(/\bhandlers\[op\]\(/)).toEqual(["src/imessage/bridge/ops.ts"]);
    expect(filesWith(/(?<!function )\b(sendSms|sendConversationMessage)\(|\.postMedia\(/)).toEqual([
      // Tells the operator the daemon did not come back, with no daemon to ask.
      "scripts/restart-supervisor.ts",
      "src/sms/sender.ts",
    ]);
  });

  test("the daemon looks before anything held can fire", () => {
    const main = readFileSync(join(REPO, "src/main.ts"), "utf8");
    const looks = main.indexOf("watchBlocked(");
    expect(looks).toBeGreaterThan(0);
    for (const later of ["replayCutOffFires({", "scheduler.start();", "await runCatchUp({"])
      expect([later, main.indexOf(later) > looks]).toEqual([later, true]);
    const inbound = readFileSync(join(REPO, "src/boot/wire-inbound.ts"), "utf8");
    const deliver = inbound.slice(inbound.indexOf("const deliverToSession ="));
    expect(deliver).toContain("leftUnanswered(");
    expect(deliver.indexOf("leftUnanswered(")).toBeLessThan(deliver.indexOf("showToRunningTurn("));
    expect(existsSync(join(REPO, "src/boot/blocked-watch.ts"))).toBe(true);
  });
});
