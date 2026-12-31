import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolResult } from "../../../src/mcp/tools/types.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { isSmsChat } from "../src/approval.ts";
import { type Membership, approverIn, groupAsk, mayTakeJob } from "../src/ask.ts";
import { PrinterRuntime } from "../src/runtime.ts";
import { type JobStatus, PrinterStore } from "../src/store.ts";
import { printerTools } from "../tools.ts";

/**
 * Where a print's go-ahead may be asked for. The case this exists for: the
 * approver said "print it" in a group text, the print had been made in
 * their own chat, and the answer was that the go-ahead could only be asked
 * for there.
 */

const APPROVER = "+15555550100";
const SAM = "+15555550101";
const KAY = "+15555550102";
const MADE_IN = `imessage:dm:${APPROVER}`;
const GROUP_TEXT = "CHgroupwithapprover";
const OTHER_GROUP_TEXT = "CHgroupwithout";

describe("who can be asked in a conversation", () => {
  const nobody: Membership = { imessageGroup: () => [], smsGroup: () => [] };

  test("the approver's own chat on either line, and nobody else's", () => {
    expect(approverIn(`imessage:dm:${APPROVER}`, [APPROVER], nobody)).toBe(APPROVER);
    expect(approverIn(`sms:dm:${APPROVER}`, [APPROVER], nobody)).toBe(APPROVER);
    expect(approverIn(`imessage:dm:${SAM}`, [APPROVER], nobody)).toBeNull();
    expect(approverIn(`sms:dm:${SAM}`, [APPROVER], nobody)).toBeNull();
    expect(approverIn(`imessage:dm:${APPROVER}`, [], nobody)).toBeNull();
  });

  test("a group counts by its own line's record of who is in it", () => {
    const asked: string[] = [];
    const members: Membership = {
      imessageGroup: (guid) => {
        asked.push(`imessage ${guid}`);
        return guid === "any;+;chat1" ? [SAM, APPROVER] : [SAM, KAY];
      },
      smsGroup: (id) => {
        asked.push(`sms ${id}`);
        return id === GROUP_TEXT ? [KAY, APPROVER] : [KAY, SAM];
      },
    };
    expect(approverIn("imessage:group:any;+;chat1", [APPROVER], members)).toBe(APPROVER);
    expect(approverIn("imessage:group:any;+;chat2", [APPROVER], members)).toBeNull();
    expect(approverIn(`sms:group:${GROUP_TEXT}`, [APPROVER], members)).toBe(APPROVER);
    expect(approverIn(`sms:group:${OTHER_GROUP_TEXT}`, [APPROVER], members)).toBeNull();
    // Each group was looked up once, on its own line and by its own id.
    expect(asked).toEqual([
      "imessage any;+;chat1",
      "imessage any;+;chat2",
      `sms ${GROUP_TEXT}`,
      `sms ${OTHER_GROUP_TEXT}`,
    ]);
  });

  test("an address is compared as the address it is, however it is written", () => {
    const members: Membership = { imessageGroup: () => [`p:${APPROVER}`], smsGroup: () => [] };
    expect(approverIn("imessage:group:any;+;chat1", [APPROVER], members)).toBe(APPROVER);
  });

  test("a helper, the mirror or a retired kind of chat has nobody in it to ask", () => {
    const everyone: Membership = { imessageGroup: () => [APPROVER], smsGroup: () => [APPROVER] };
    expect(approverIn(`agent:${APPROVER}`, [APPROVER], everyone)).toBeNull();
    expect(approverIn(`mirror:${APPROVER}`, [APPROVER], everyone)).toBeNull();
    expect(approverIn(`grok:dm:${APPROVER}`, [APPROVER], everyone)).toBeNull();
  });
});

describe("where an ask made from a group goes", () => {
  test("into the group, on the group's own line, when an approver is in it", () => {
    const text = groupAsk(`sms:group:${GROUP_TEXT}`, APPROVER)!;
    expect(text).toEqual({ chatGuid: `sms:${GROUP_TEXT}`, to: GROUP_TEXT, bySms: true });
    // The answer is read by this guid, so it has to be one the text line owns.
    expect(isSmsChat(text.chatGuid)).toBe(true);
    const blue = groupAsk("imessage:group:any;+;chat1", APPROVER)!;
    expect(blue).toEqual({ chatGuid: "any;+;chat1", to: "any;+;chat1", bySms: false });
    expect(isSmsChat(blue.chatGuid)).toBe(false);
  });

  test("nowhere in the group when no approver is in it, and a DM is not a group", () => {
    expect(groupAsk(`sms:group:${GROUP_TEXT}`, null)).toBeNull();
    expect(groupAsk("imessage:group:any;+;chat1", null)).toBeNull();
    expect(groupAsk(`sms:dm:${APPROVER}`, APPROVER)).toBeNull();
    expect(groupAsk(`imessage:dm:${APPROVER}`, APPROVER)).toBeNull();
  });
});

describe("which print may be asked for from another conversation", () => {
  const takeable: JobStatus[] = ["draft", "awaiting_approval", "approved", "declined"];
  const not: JobStatus[] = ["starting", "printing", "finished", "failed", "cancelled"];

  test("only its go-ahead, only before it starts, only with an approver in the room", () => {
    for (const jobStatus of takeable) {
      expect(mayTakeJob({ action: "start", jobStatus, approverHere: APPROVER })).toBe(true);
      expect(mayTakeJob({ action: "start", jobStatus, approverHere: null })).toBe(false);
      for (const action of ["plate", "filament", "cancel", "resume", "grant"] as const)
        expect(mayTakeJob({ action, jobStatus, approverHere: APPROVER })).toBe(false);
    }
    for (const jobStatus of not)
      expect(mayTakeJob({ action: "start", jobStatus, approverHere: APPROVER })).toBe(false);
  });
});

const dir = mkdtempSync(join(tmpdir(), "printer-ask-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const newJob = (store: PrinterStore, over: { workId?: number | null } = {}) =>
  store.createJob({
    title: "Bracket",
    requester: "Sam",
    requesterHandle: APPROVER,
    originSession: MADE_IN,
    originChat: `any;-;${APPROVER}`,
    file: join(dir, "bracket.gcode.3mf"),
    source: "",
    plate: 1,
    plateType: "Textured PEI Plate",
    needs: [],
    estimateS: 3600,
    weightG: 40,
    settings: {},
    preview: "",
    workId: over.workId ?? null,
  });

describe("a print handed to another conversation", () => {
  const store = new PrinterStore(dir);
  afterAll(() => store.close());
  const ask = (jobId: number, action: "start" | "plate" | "filament", sessionKey: string) =>
    store.createApproval({
      jobId,
      action,
      chatGuid: "c",
      sessionKey,
      askedMs: Date.now(),
      askText: "",
      trays: "",
      plan: null,
    });
  const there = { session: `sms:group:${GROUP_TEXT}`, chat: `sms:${GROUP_TEXT}` };

  test("belongs to that one, waits for a new yes, and its old asks stop counting", () => {
    const job = newJob(store);
    const start = ask(job.id, "start", MADE_IN);
    store.decide(start.id, "approved", APPROVER, "yes", Date.now());
    store.updateJob(job.id, { status: "approved" });
    const plate = ask(job.id, "plate", MADE_IN);
    const filament = ask(job.id, "filament", MADE_IN);

    expect(store.moveJob(job.id, there)).toBe(true);

    const moved = store.job(job.id)!;
    expect(moved.originSession).toBe(there.session);
    expect(moved.originChat).toBe(there.chat);
    expect(moved.status).toBe("draft");
    for (const a of [start, plate, filament]) expect(store.approval(a.id)!.status).toBe("expired");
    expect(store.liveApproval(job.id, "start")).toBeNull();
    expect(store.events(job.id).map((e) => e.kind)).toContain("job_moved");
  });

  test("an ask the new conversation already made is left alone, and so is another print's", () => {
    const job = newJob(store);
    const other = newJob(store);
    const theirs = ask(other.id, "start", MADE_IN);
    const here = ask(job.id, "plate", there.session);
    expect(store.moveJob(job.id, there)).toBe(true);
    expect(store.approval(here.id)!.status).toBe("pending");
    expect(store.approval(theirs.id)!.status).toBe("pending");
    expect(store.job(other.id)!.originSession).toBe(MADE_IN);
  });

  test("a print already where it is asked to go, or already started, does not move", () => {
    const job = newJob(store);
    const mine = ask(job.id, "start", MADE_IN);
    expect(store.moveJob(job.id, { session: MADE_IN, chat: "x" })).toBe(false);
    expect(store.approval(mine.id)!.status).toBe("pending");
    for (const status of ["starting", "printing", "finished", "failed", "cancelled"] as const) {
      store.updateJob(job.id, { status });
      expect(store.moveJob(job.id, there)).toBe(false);
      expect(store.job(job.id)!.originSession).toBe(MADE_IN);
      expect(store.job(job.id)!.status).toBe(status);
    }
    expect(store.moveJob(99_999, there)).toBe(false);
  });
});

describe("asking for the go-ahead from a conversation the print was not made in", () => {
  // The printer is named but cannot be reached, and the print is in no work
  // log: every case below stops at a check that comes before anything is
  // sent, and which check it stops at says how far it got.
  const tools = (sessionKey: string) => {
    const ctx = {
      config: {
        printer: { enabled: true, host: "192.0.2.1", access_code: "12345678", serial: "SERIAL" },
        security: { operator_handles: [APPROVER] },
        alerts: { operator_handle: "" },
        owner: { name: "Alex Example" },
        shelf: { origin: "" },
        claude: { model: "m", agent_model: "" },
        sms: { enabled: true },
        paths: { chat_db: join(dir, "none.db"), data_dir: dir },
      },
      sessionKey,
      chatGuids: [],
      sandboxPath: dir,
      dataDir: dir,
      contacts: { displayName: () => null, canon: (h: string) => h, peopleNamed: () => [] },
    } as unknown as ToolContext;
    return Object.fromEntries(printerTools(ctx).map((t) => [t.name, t]));
  };
  const textOf = (r: ToolResult) =>
    r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const askFrom = async (sessionKey: string, jobId: number, action = "start") =>
    textOf(
      await tools(sessionKey).print_request_approval!.handler({
        action,
        job_id: jobId,
        message: "Ready to print the bracket.",
      }),
    );
  const sms = new SmsStore(dir);
  sms.upsertGroup({
    conversationSid: GROUP_TEXT,
    friendlyName: null,
    participants: [KAY, APPROVER],
  });
  sms.upsertGroup({
    conversationSid: OTHER_GROUP_TEXT,
    friendlyName: null,
    participants: [KAY, SAM],
  });
  sms.close();
  const store = new PrinterStore(dir);
  afterAll(() => store.close());
  const REFUSED = "Ask from the conversation the print belongs to.";
  const PAST_THE_DOOR = "This print is not in the shared work log.";

  test("a group text the approver is in may ask; one they are not in may not", async () => {
    const job = newJob(store);
    expect(await askFrom(`sms:group:${GROUP_TEXT}`, job.id)).toStartWith(PAST_THE_DOOR);
    expect(await askFrom(`sms:group:${OTHER_GROUP_TEXT}`, job.id)).toStartWith(REFUSED);
    expect(await askFrom("sms:group:CHnobodyknows", job.id)).toStartWith(REFUSED);
  });

  test("another person's chat may not, on either line", async () => {
    const job = newJob(store);
    expect(await askFrom(`imessage:dm:${SAM}`, job.id)).toStartWith(REFUSED);
    expect(await askFrom(`sms:dm:${SAM}`, job.id)).toStartWith(REFUSED);
  });

  test("the conversation that made it still may, and nothing has moved before an ask goes out", async () => {
    const job = newJob(store);
    expect(await askFrom(MADE_IN, job.id)).toStartWith(PAST_THE_DOOR);
    await askFrom(`sms:group:${GROUP_TEXT}`, job.id);
    expect(store.job(job.id)!.originSession).toBe(MADE_IN);
    expect(store.events(job.id).map((e) => e.kind)).not.toContain("job_moved");
  });

  test("only the go-ahead can be asked for from elsewhere, and only before the print starts", async () => {
    const job = newJob(store);
    for (const action of ["plate", "filament"])
      expect(await askFrom(`sms:group:${GROUP_TEXT}`, job.id, action)).toStartWith(REFUSED);
    store.updateJob(job.id, { status: "printing" });
    expect(await askFrom(`sms:group:${GROUP_TEXT}`, job.id)).toContain(
      "cannot be brought into this conversation now",
    );
  });

  test("the print moves only after the ask has gone, and a group text is asked by text", () => {
    const folder = join(import.meta.dir, "..", "tools");
    const tool = readFileSync(join(folder, "approval.ts"), "utf8");
    expect(tool).toContain('name: "print_request_approval"');
    const sentBySms = tool.indexOf("await sendIntoSmsConversation(ctx, body, attachments[0])");
    const sendFailed = tool.indexOf("Could not send the ask");
    const move = tool.indexOf("s.moveJob(");
    const recorded = tool.indexOf("s.createApproval(");
    expect(sentBySms).toBeGreaterThan(0);
    expect(sendFailed).toBeGreaterThan(sentBySms);
    expect(move).toBeGreaterThan(sendFailed);
    expect(recorded).toBeGreaterThan(move);
    // One place moves a print, and it is here.
    const src = readdirSync(folder).map((f) => readFileSync(join(folder, f), "utf8"));
    expect(src.join("\n").split("moveJob(").length - 1).toBe(1);
    // Which line the ask goes out on is the route's answer and nothing else's.
    expect(tool).toContain("const group = groupAsk(ctx.sessionKey, present);");
    expect(tool).toContain("const bySms = group?.bySms ?? false;");
    expect(tool).toContain("chatGuid = group.chatGuid;");
    // The answer to every ask this tool reads comes through the one reader.
    expect(tool).not.toContain("findDecision(");
    expect(tool.split("decisionOf(").length - 1).toBe(2);
  });
});

describe("the daemon reads a group text's answer", () => {
  const home = mkdtempSync(join(tmpdir(), "printer-ask-runtime-"));
  const chat = join(home, "chat.db");
  {
    const c = new Database(chat);
    c.exec("PRAGMA journal_mode = WAL");
    c.exec(`CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, handle_id INTEGER, is_from_me INTEGER,
      date INTEGER, attributedBody BLOB, associated_message_guid TEXT, associated_message_type INTEGER);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT); CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);`);
    c.close();
  }
  const config = {
    paths: { chat_db: chat, data_dir: home },
    security: { operator_handles: [APPROVER] },
    alerts: { operator_handle: "" },
    owner: { name: "Alex Example" },
    shelf: { origin: "https://print.example.com" },
    claude: { model: "m", agent_model: "" },
    sms: { enabled: true },
    printer: { enabled: true, host: "127.0.0.1", access_code: "12345678", serial: "SERIAL" },
  };
  const fired: Array<{ session: string; text: string }> = [];
  // Not started: no listener, no camera, no timers.
  const rt = new PrinterRuntime(
    config as unknown as Config,
    {
      enabled: true,
      host: "127.0.0.1",
      access_code: "12345678",
      serial: "SERIAL",
      name: "the printer",
      approvers: [],
      approver_name: "",
      plate: "textured_pei",
      timelapse: true,
      slicer_path: "/nonexistent",
      page_origin: "",
      vision_model: "",
      approval_ttl_hours: 12,
      auto_progress: [25, 50, 75],
      first_layer_check: true,
      camera_fps: 1,
      send_via: "auto",
      bambu_connect_app: "/nonexistent/Bambu Connect.app",
    },
    home,
    (session, text) => fired.push({ session, text }),
  );
  const line = new SmsStore(home);
  afterAll(async () => {
    line.close();
    await rt.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const SESSION = `sms:group:${GROUP_TEXT}`;
  const asked = (conversation = GROUP_TEXT) => {
    const job = rt.store.createJob({
      title: "Bracket",
      requester: "Sam",
      requesterHandle: "",
      originSession: SESSION,
      originChat: `sms:${GROUP_TEXT}`,
      file: join(home, "bracket.gcode.3mf"),
      source: "",
      plate: 1,
      plateType: "Textured PEI Plate",
      needs: [],
      estimateS: 3600,
      weightG: 40,
      settings: {},
      preview: "",
      workId: null,
    });
    const askedMs = Date.now() - 60_000;
    const ask = rt.store.createApproval({
      jobId: job.id,
      action: "start",
      chatGuid: `sms:${conversation}`,
      sessionKey: SESSION,
      askedMs,
      askText: "Ready to print the bracket. Reply yes to print it, or no.",
      trays: "",
      plan: null,
    });
    rt.store.updateJob(job.id, { status: "awaiting_approval" });
    return { job, ask, askedMs };
  };
  let n = 0;
  const said = (conversation: string, from: string, body: string, atMs: number) =>
    line.record({
      conversation,
      direction: "in",
      body,
      fromHandle: from,
      messageSid: `SMrt${++n}`,
      atMs,
    });

  test("someone else's yes changes nothing; the approver's approves the print and wakes the group", () => {
    const conversation = "CHfirst";
    const { job, ask, askedMs } = asked(conversation);
    said(conversation, KAY, "yes", askedMs + 1_000);
    rt.checkApprovals();
    expect(rt.store.approval(ask.id)!.status).toBe("pending");
    expect(fired).toHaveLength(0);

    said(conversation, APPROVER, "Yes go ahead", askedMs + 2_000);
    rt.checkApprovals();
    expect(rt.store.approval(ask.id)).toMatchObject({
      status: "approved",
      decidedBy: APPROVER,
      decidedText: "Yes go ahead",
      decidedMs: askedMs + 2_000,
    });
    expect(rt.store.job(job.id)!.status).toBe("approved");
    expect(fired).toHaveLength(1);
    expect(fired[0]!.session).toBe(SESSION);
    expect(fired[0]!.text).toContain(`said yes to print job ${job.id}`);
    expect(fired[0]!.text).toContain(`print_start with job_id ${job.id}`);
  });

  test("with the text line off, an ask made there has no answer", () => {
    const conversation = "CHsecond";
    const { ask, askedMs } = asked(conversation);
    said(conversation, APPROVER, "yes", askedMs + 1_000);
    fired.length = 0;
    config.sms.enabled = false;
    rt.checkApprovals();
    expect(rt.store.approval(ask.id)!.status).toBe("pending");
    expect(fired).toHaveLength(0);
    config.sms.enabled = true;
    rt.checkApprovals();
    expect(rt.store.approval(ask.id)!.status).toBe("approved");
  });
});
