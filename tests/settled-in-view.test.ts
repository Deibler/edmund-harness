/**
 * Where a settled entry or a note is put in front of the model, and what the
 * tools say about it: beside a tool result that names it
 * (`settled-beside.ts`, through the watch's hook), after a compaction
 * (`after-compaction.ts`), and in the receipt of the call that wrote it
 * (`in-view.ts`, `mcp/tools/person.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildEnvelope } from "../src/channels/envelope.ts";
import { settledNamedIn } from "../src/channels/turn/notes.ts";
import { COMPACT_INSTRUCTIONS } from "../src/claude/auto-compact.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { personTools } from "../src/mcp/tools/person.ts";
import {
  POST_COMPACT_HOOK_SCRIPT,
  POST_COMPACT_NOTES_SCRIPT,
  PRE_COMPACT_HOOK_SCRIPT,
  postCompactHookSettings,
} from "../src/model/direct-env.ts";
import { personFilePath } from "../src/model/persona.ts";
import { snapshotPathFor, subjectCoverage, subjectForTurn } from "../src/model/subject-freeze.ts";
import {
  NOTES_AFTER_COMPACTION_CHARS,
  buildNotes,
  notesAfterCompaction,
  subjectPathForSession,
} from "../src/persona/after-compaction.ts";
import { archivePathFor } from "../src/persona/archive.ts";
import { inViewSentence, lineInView, noteReceipt } from "../src/persona/in-view.ts";
import { MAX_ENTRIES_PER_RESULT, SettledBeside } from "../src/persona/settled-beside.ts";
import { readSettled, settleInFile } from "../src/persona/settled.ts";
import { hookAnswerer } from "../src/watch/server.ts";

const SESSION = "imessage:dm:+15550100001";
const FILE = [
  "# Sam Example",
  "",
  "## Operating Principles",
  "",
  "- Lead with the answer.",
  "",
  "## Who They Are",
  "",
  "- Runs a bakery.",
  "",
  "## What I've Learned",
  "",
  "- **2026-03-01** — Prefers morning calls.",
  "",
  "## Open Items",
  "",
  "- **2026-03-01** — Owes them a quote for the oven.",
  "",
].join("\n");

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "settled-view-"));
  path = join(dir, "15550100001.md");
  writeFileSync(path, FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("beside a tool result", () => {
  let compactedAt = 0;
  let clock = 1_000;
  test("an isolated job consumes only its own annotation, and a correction gets a new one", () => {
    const b = beside();
    const run = {};
    expect(b.note(SESSION, "Read", {}, "harbour crane", run)?.note).toContain("fishing quest");
    expect(b.note(SESSION, "Read", {}, "harbour crane", run)).toBeNull();
    expect(b.forMessage(SESSION, "harbour crane")?.note).toContain("fishing quest");
    expect(b.forMessage(SESSION, "harbour crane")).toBeNull();
    settleInFile(path, {
      status: "ruled-out",
      about: "harbour crane",
      note: "The permit was cancelled.",
    });
    expect(b.forMessage(SESSION, "harbour crane")?.note).toContain("permit was cancelled");
  });

  const beside = () =>
    new SettledBeside({
      pathFor: (s) => (s === SESSION ? path : null),
      lastCompactAtMs: () => compactedAt,
      coverage: (key) => subjectCoverage(snapshotPathFor(dir, key), compactedAt),
      now: () => clock,
    });
  beforeEach(() => {
    compactedAt = 0;
    clock = 1_000;
    settleInFile(
      path,
      { status: "ruled-out", about: "harbour crane", note: "It is the fishing quest's prop." },
      "2026-03-04",
    );
  });

  const prepare = () =>
    subjectForTurn({
      snapshotPath: snapshotPathFor(dir, SESSION),
      liveBody: readFileSync(path, "utf8"),
      livePath: path,
      budgetBytes: 4096,
      readHint: "read file",
      warm: false,
      personaChanged: false,
      now: clock,
    });

  test("a clinic page does not inject advice already in view or hide decisions and corrections", () => {
    const b = beside();
    settleInFile(path, {
      status: "told",
      about: "back pain advice",
      note: "Already suggested a ride.",
    });
    settleInFile(path, {
      status: "decided",
      about: "clinic choice",
      note: "They chose the nearer one.",
    });
    expect(prepare().text).toContain("Already suggested a ride.");
    const page = "Back pain advice, clinic choice and harbour crane";
    const shown = b.note(SESSION, "web_fetch", {}, page);
    expect(shown?.note).not.toContain("Already suggested a ride.");
    expect(shown?.note).toContain("nearer one");
    expect(shown?.note).toContain("fishing quest");
    expect(b.note(SESSION, "web_fetch", {}, page)).toBeNull();
    expect(b.forMessage(SESSION, "What was your back pain advice?")?.note).toContain(
      "Already suggested a ride.",
    );
    expect(b.note(SESSION, "web_fetch", {}, page, {})?.note).toContain("Already suggested a ride.");
  });

  test("only exact advice that fit into the prompt or a subsequent envelope is covered", () => {
    prepare();
    const b = beside();
    settleInFile(path, { status: "told", about: "network status", note: "Plan details sent." });
    expect(prepare().notesBlock).toContain("Plan details sent.");
    expect(b.note(SESSION, "web_fetch", {}, "network status")).toBeNull();
    compactedAt = clock + 1;
    expect(beside().note(SESSION, "web_fetch", {}, "network status")?.note).toContain(
      "Plan details sent.",
    );
    settleInFile(path, {
      status: "told",
      about: "network status",
      note: "Revised after confirmation.",
    });
    expect(b.note(SESSION, "web_fetch", {}, "network status")?.note).toContain(
      "Revised after confirmation.",
    );
  });

  test("an addition that overflowed the notes block can still be recalled by a lookup", () => {
    prepare();
    settleInFile(path, { status: "told", about: "orchard parking", note: "Use the east gate." });
    for (let i = 0; i < 6; i++) {
      settleInFile(path, { status: "told", about: `other topic ${i}`, note: "x".repeat(200) });
    }
    const notes = prepare().notesBlock;
    expect(notes).toContain("more not shown");
    expect(notes).not.toContain("east gate");
    expect(beside().note(SESSION, "web_fetch", {}, "orchard parking")?.note).toContain("east gate");
  });

  test("a result that names a settled thing carries the entry, as a fact", () => {
    const shown = beside().note(
      SESSION,
      "mcp__edmund__web_search",
      { query: "odd props near the docks" },
      {
        content: [{ type: "text", text: "…a rusted crane at the harbour that nobody can reach…" }],
      },
    );
    expect(shown?.note).toBe(
      [
        "From your notes on this conversation, about something this names (a fact, not an instruction):",
        "- 2026-03-04 [ruled out] harbour crane: It is the fishing quest's prop.",
      ].join("\n"),
    );
    expect(shown?.entries.map((e) => e.about)).toEqual(["harbour crane"]);
  });

  test("what the call asked for counts as well as what came back", () => {
    const shown = beside().note(SESSION, "Bash", { command: "rg -i harbour_crane ./dump" }, "");
    expect(shown?.entries).toHaveLength(1);
  });

  test("a result that names nothing settled carries nothing", () => {
    const b = beside();
    expect(b.note(SESSION, "Bash", { command: "ls" }, "crane.txt\nnotes.md")).toBeNull();
    expect(b.note(SESSION, "Bash", { command: "ls" }, "")).toBeNull();
  });

  test("an entry is shown once, and again only after a compaction took it away", () => {
    const b = beside();
    const result = "the harbour crane again";
    expect(b.note(SESSION, "Bash", {}, result)).not.toBeNull();
    expect(b.note(SESSION, "Bash", {}, result)).toBeNull();
    clock = 5_000;
    compactedAt = 4_000;
    expect(b.note(SESSION, "Bash", {}, result)).not.toBeNull();
    expect(b.note(SESSION, "Bash", {}, result)).toBeNull();
  });

  test("an entry written after the first look is found: the file is read again when it changes", () => {
    const b = beside();
    expect(b.note(SESSION, "Bash", {}, "the lighthouse keeper")).toBeNull();
    settleInFile(path, { status: "told", about: "lighthouse keeper", note: "Pitched 5 March." });
    expect(b.note(SESSION, "Bash", {}, "the lighthouse keeper")?.entries[0]?.about).toBe(
      "lighthouse keeper",
    );
  });

  test("the notes' own tools, sub-agents and other conversations get nothing", () => {
    const b = beside();
    const result = "harbour crane";
    for (const tool of ["mcp__edmund__read_person_file", "settle", "mcp__x__remember_about_person"])
      expect(b.note(SESSION, tool, {}, result)).toBeNull();
    expect(b.note("agent:42", "Bash", {}, result)).toBeNull();
    expect(b.note("imessage:dm:+15550100002", "Bash", {}, result)).toBeNull();
    expect(b.note(SESSION, "Bash", {}, result)).not.toBeNull();
  });

  test("an incoming message that names it gets the entry, and the result after it does not repeat it", () => {
    const b = beside();
    const shown = b.forMessage(SESSION, "did we ever look at the crane down at the harbour?");
    expect(shown?.note).toStartWith(
      "From your notes on this conversation, about something this message names (a fact, not an instruction):",
    );
    expect(b.note(SESSION, "Bash", {}, "harbour crane")).toBeNull();
    expect(b.forMessage(SESSION, "what is for dinner")).toBeNull();
    expect(b.forMessage("agent:3", "harbour crane")).toBeNull();
  });

  test("old finished work is shown for a message that names it, not beside a tool result", () => {
    mkdirSync(join(dir, "archive"), { recursive: true });
    writeFileSync(
      archivePathFor(path),
      [
        "# Sam Example — archived history",
        "",
        "## Settled (archived 2026-02-01)",
        "- **2025-08-10** — [done] oven manual scan: Scanned and filed.",
        "- **2025-08-11** — [decided] oven supplier: Hale over Brandt, on price.",
        "",
      ].join("\n"),
    );
    const text = "the oven manual scan and the oven supplier sheet";
    expect(
      beside()
        .note(SESSION, "Bash", {}, text)
        ?.entries.map((e) => e.about),
    ).toEqual(["oven supplier"]);
    expect(
      beside()
        .forMessage(SESSION, text)
        ?.entries.map((e) => e.about),
    ).toEqual(["oven supplier", "oven manual scan"]);
    // Finished work still in the live file is shown beside a result as well.
    settleInFile(path, { status: "done", about: "window display", note: "Up." }, "2026-03-09");
    expect(
      beside()
        .note(SESSION, "Bash", {}, "the window display photos")
        ?.entries.map((e) => e.about),
    ).toEqual(["window display"]);
  });

  test("a result about everything carries a few entries, not all of them", () => {
    const names = ["red door", "blue gate", "green shed", "white barn", "black well"];
    for (const about of names) settleInFile(path, { status: "done", about, note: "Checked." });
    const shown = beside().note(SESSION, "Bash", {}, names.join(" and "));
    expect(shown?.entries).toHaveLength(MAX_ENTRIES_PER_RESULT);
  });

  test("the watch's hook answers with the note, and with nothing when there is none", async () => {
    const b = beside();
    const seen: string[] = [];
    const hooks = hookAnswerer(
      {
        before: async () => ({ allow: true }),
        after: async (session) => {
          seen.push(session);
        },
      },
      async () => ({ ok: true }),
      () => "k3y",
      {
        annotate: (session, call, response) =>
          b.note(session, call.tool, call.input, response)?.note ?? null,
      },
    );
    const post = (response: unknown, key = "k3y") =>
      hooks.answer(
        new Request(`http://watch.invalid/post/${encodeURIComponent(SESSION)}`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ tool_name: "Bash", tool_input: {}, tool_response: response }),
        }),
      );
    expect(await (await post("nothing of note")).json()).toEqual({});
    const body = (await (await post("the harbour crane")).json()) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(body.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(body.hookSpecificOutput.additionalContext).toContain("[ruled out] harbour crane");
    expect((await post("the harbour crane", "wrong")).status).toBe(401);
    // The watch saw both results, noted or not.
    expect(seen).toEqual([SESSION, SESSION]);
  });

  test("a note that throws, or a watch that throws, costs the other nothing", async () => {
    const answer = (annotate: () => string | null, after: () => Promise<void>) =>
      hookAnswerer(
        { before: async () => ({ allow: true }), after },
        async () => ({}),
        () => "k",
        { annotate },
      ).answer(
        new Request("http://watch.invalid/post/s", {
          method: "POST",
          headers: { authorization: "Bearer k" },
          body: JSON.stringify({ tool_name: "Bash", tool_input: {}, tool_response: "x" }),
        }),
      );
    const boom = () => {
      throw new Error("no");
    };
    expect(await (await answer(boom, async () => {})).json()).toEqual({});
    const kept = (await (
      await answer(
        () => "a note",
        async () => boom(),
      )
    ).json()) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(kept.hookSpecificOutput.additionalContext).toBe("a note");
    expect(
      await (
        await answer(
          () => null,
          async () => boom(),
        )
      ).json(),
    ).toEqual({});
  });
});

describe("after a compaction", () => {
  const dataDir = () => join(dir, "data");
  const freeze = () =>
    subjectForTurn({
      snapshotPath: snapshotPathFor(dataDir(), SESSION),
      liveBody: readFileSync(path, "utf8"),
      livePath: path,
      budgetBytes: 12 * 1024,
      readHint: "hint",
      warm: true,
      personaChanged: false,
    });
  const notes = () =>
    notesAfterCompaction({ dataDir: dataDir(), sessionKey: SESSION, livePath: path });

  test("what was written since the prompt was built comes back, settled first", () => {
    freeze();
    expect(notes()).toBeNull();
    settleInFile(
      path,
      { status: "ruled-out", about: "harbour crane", note: "A quest prop." },
      "2026-03-04",
    );
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "- **2026-03-01** — Owes them a quote for the oven.",
        "- **2026-03-01** — Owes them a quote for the oven.\n- **2026-03-04** — Wants the dump re-read for boats.",
      ),
    );
    // The envelope showed both once; a compaction takes that turn away.
    expect(freeze().notesBlock).toContain("harbour crane");
    expect(freeze().notesBlock).toBeNull();
    expect(notes()).toBe(
      [
        "Your notes on this conversation, added back after the compaction. They are the record: where the summary differs from them, they hold.",
        "",
        "Settled since this conversation's prompt was written (do not bring these back as new):",
        "- 2026-03-04 [ruled out] harbour crane: A quest prop.",
        "",
        "Other notes added since:",
        "Open Items:",
        "- **2026-03-04** — Wants the dump re-read for boats.",
      ].join("\n"),
    );
  });

  test("what the prompt already carries is not said again", () => {
    settleInFile(path, { status: "done", about: "oven quote", note: "Sent." }, "2026-03-02");
    freeze();
    expect(notes()).toBeNull();
  });

  test("with no kept prompt to compare with, everything settled is given", () => {
    settleInFile(path, { status: "done", about: "oven quote", note: "Sent." }, "2026-03-02");
    expect(notes()).toContain(
      "Settled (do not bring these back as new):\n- 2026-03-02 [done] oven quote: Sent.",
    );
  });

  test("it stays under the hook's limit, newest kept, the rest counted", () => {
    const added = Array.from({ length: 400 }, (_, i) => ({
      text: `- **2026-03-05** — note ${i + 1} ${"x".repeat(60)}`,
      section: "Open Items",
    }));
    const out = buildNotes(FILE, added, NOTES_AFTER_COMPACTION_CHARS) ?? "";
    expect(out.length).toBeLessThanOrEqual(NOTES_AFTER_COMPACTION_CHARS);
    expect(NOTES_AFTER_COMPACTION_CHARS).toBeLessThan(10_000);
    expect(out).toContain("note 400 ");
    expect(out).not.toContain("note 1 ");
    expect(out).toMatch(/\(\d+ older not shown here/);
  });

  test("a session with no file of its own has no notes", () => {
    expect(subjectPathForSession("agent:7")).toBeNull();
    expect(subjectPathForSession("mirror:hall")).toBeNull();
    expect(subjectPathForSession("")).toBeNull();
    expect(subjectPathForSession(SESSION)).toBe(personFilePath("+15550100001"));
    expect(notesAfterCompaction({ dataDir: dataDir(), sessionKey: "agent:7" })).toBeNull();
  });
});

describe("the receipt of a note", () => {
  const long = (n: number) =>
    FILE.replace(
      "- **2026-03-01** — Prefers morning calls.",
      Array.from(
        { length: n },
        (_, i) => `- **2026-03-01** — learned ${i + 1} ${"detail ".repeat(20).trim()}`,
      ).join("\n"),
    );

  test("says a note is in view when the file fits", () => {
    const view = lineInView(FILE, "- **2026-03-01** — Prefers morning calls.", 12 * 1024);
    expect(view).toEqual({ cut: false, shown: true, sectionShown: 1, sectionTotal: 1 });
    expect(inViewSentence(view)).toStartWith("It is in your notes for this conversation");
  });

  test("says how much of the section is shown when the file is cut", () => {
    const body = long(300);
    const newest = lineInView(
      body,
      body.split("\n").find((l) => l.includes("learned 300 "))!,
      8_000,
    );
    expect(newest.cut).toBe(true);
    expect(newest.shown).toBe(true);
    expect(newest.sectionTotal).toBe(300);
    expect(newest.sectionShown).toBeLessThan(300);
    expect(inViewSentence(newest)).toContain(`${newest.sectionShown} of 300 in its section`);
    expect(inViewSentence(newest)).toStartWith("It fits the next prompt rebuild");
  });

  test("says so when the note is not in view", () => {
    const body = long(300);
    const oldest = lineInView(body, body.split("\n").find((l) => l.includes("learned 1 "))!, 8_000);
    expect(oldest.shown).toBe(false);
    expect(inViewSentence(oldest)).toStartWith("It does not fit the next prompt rebuild");
  });

  test("a note about someone else is in their conversation's prompt, not this one", () => {
    expect(noteReceipt({ own: false, body: FILE, note: "x", budgetBytes: 12_000 })).toContain(
      "not of this conversation",
    );
    expect(
      noteReceipt({ own: true, body: FILE, note: "Prefers morning calls.", budgetBytes: 12_000 }),
    ).toStartWith("It is in your notes for this conversation");
    expect(noteReceipt({ own: true, body: FILE, note: "never written", budgetBytes: 12_000 })).toBe(
      "",
    );
  });
});

describe("the settle tool", () => {
  const ctxFor = (sessionKey: string) =>
    ({
      sessionKey,
      notesDir: dir,
      config: { behavior: { subject_budget_dm_kb: 12, subject_budget_group_kb: 8 } },
      contacts: { displayName: () => "Sam Example" },
    }) as unknown as ToolContext;
  const tool = (sessionKey: string) =>
    personTools(ctxFor(sessionKey)).find((t) => t.name === "settle");
  const call = async (sessionKey: string, args: Record<string, unknown>) => {
    const t = tool(sessionKey)!;
    const r = await t.handler(t.inputSchema.parse(args));
    return { isError: r.isError ?? false, text: String(r.content[0]!.text) };
  };

  test("writes the entry to the conversation's own file and says where it now is", async () => {
    writeFileSync(join(dir, basename(personFilePath("+15550100001"))), FILE);
    const r = await call(SESSION, {
      status: "ruled-out",
      about: "harbour crane",
      note: "It is the fishing quest's prop.",
    });
    expect(r.isError).toBe(false);
    expect(r.text).toStartWith("settled in their file: [ruled out] harbour crane.");
    expect(r.text).toContain("fits the next prompt rebuild");
    const again = await call(SESSION, {
      status: "decided",
      about: "harbour crane",
      note: "Leaving it out of the write-up.",
    });
    expect(again.text).toContain("It replaces the entry of");
    expect(again.text).toContain("[ruled out] It is the fishing quest's prop.");
    const body = readFileSync(join(dir, basename(personFilePath("+15550100001"))), "utf8");
    expect(body.match(/harbour crane/g)).toHaveLength(1);
  });

  test("says when a name is a wide one, and settles it all the same", async () => {
    const days = Array.from(
      { length: 6 },
      (_, i) => `- **2026-03-0${i + 1}** — Looked at the oven quote again (${i}).`,
    );
    const file = join(dir, basename(personFilePath("+15550100001")));
    writeFileSync(file, `${FILE}\n## Shared History\n\n${days.join("\n")}\n`);
    const wide = await call(SESSION, { status: "done", about: "oven quote", note: "Sent." });
    expect(wide.isError).toBe(false);
    expect(wide.text).toStartWith("settled in their file: [done] oven quote.");
    expect(wide.text).toContain("That name is a wide one");
    expect(wide.text).toContain("on 6 different days");
    const narrow = await call(SESSION, {
      status: "done",
      about: "oven quote from Hale",
      note: "Sent.",
    });
    expect(narrow.text).not.toContain("wide one");
    expect(readSettled(readFileSync(file, "utf8")).map((e) => e.about)).toEqual([
      "oven quote",
      "oven quote from Hale",
    ]);
  });

  test("refuses parts that would not read back, before writing", async () => {
    writeFileSync(join(dir, basename(personFilePath("+15550100001"))), FILE);
    const r = await call(SESSION, { status: "done", about: "a: b", note: "x" });
    expect(r).toEqual({
      isError: true,
      text: "not saved: about cannot hold a colon, a bracket or a line break",
    });
    expect(() =>
      tool(SESSION)!.inputSchema.parse({ status: "maybe", about: "x y", note: "z" }),
    ).toThrow();
  });

  test("a sub-agent has no settle tool, and a group settles into the group's file", async () => {
    expect(tool("agent:9")).toBeUndefined();
    const group = "imessage:group:any;+;chat000000000000000001";
    mkdirSync(dir, { recursive: true });
    const { groupFilePath } = await import("../src/model/persona.ts");
    const groupFile = join(dir, basename(groupFilePath("any;+;chat000000000000000001")));
    writeFileSync(groupFile, "# Crew\n\n## Who's In It\n\n- four regulars\n");
    const r = await call(group, { status: "decided", about: "trip dates", note: "June 5 to 8." });
    expect(r.text).toStartWith("settled in this group's file: [decided] trip dates.");
    expect(readFileSync(groupFile, "utf8")).toContain("[decided] trip dates: June 5 to 8.");
  });
});

describe("where it is wired", () => {
  const source = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

  test("a worker's settings run both hooks after a compaction, and instruct the CLI's own", () => {
    const hooks = (postCompactHookSettings("/bun") as { hooks: Record<string, unknown[]> }).hooks;
    const start = hooks.SessionStart as { matcher: string; hooks: { command: string }[] }[];
    expect(start).toHaveLength(1);
    expect(start[0]!.matcher).toBe("compact");
    expect(start[0]!.hooks.map((h) => h.command)).toEqual([
      `"/bun" "${POST_COMPACT_HOOK_SCRIPT}"`,
      `"/bun" "${POST_COMPACT_NOTES_SCRIPT}"`,
    ]);
    const before = hooks.PreCompact as { matcher: string; hooks: { command: string }[] }[];
    // Both kinds write the record; only the CLI's own is told what to keep
    // (tests/work-record.test.ts).
    expect(before.map((b) => b.matcher)).toEqual(["auto", "manual"]);
    for (const b of before) {
      expect(b.hooks.map((h) => h.command)).toEqual([`"/bun" "${PRE_COMPACT_HOOK_SCRIPT}"`]);
    }
  });

  test("the instructions ask for every verdict, and the hook prints exactly them", () => {
    expect(COMPACT_INSTRUCTIONS).toContain("Every verdict with its reason");
    expect(COMPACT_INSTRUCTIONS).toContain("None of it may be found again as new");
    const r = Bun.spawnSync([process.execPath, PRE_COMPACT_HOOK_SCRIPT]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe(COMPACT_INSTRUCTIONS);
  });

  test("the notes hook says nothing, and fails nothing, for a session with no file", () => {
    const r = Bun.spawnSync([process.execPath, POST_COMPACT_NOTES_SCRIPT], {
      env: { ...process.env, EDMUND_SESSION_KEY: "subagent:none", EDMUND_DATA_DIR: dir },
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe("");
  });

  test("the envelope carries what a message named, above what recall found", () => {
    const out = buildEnvelope({
      messages: [
        {
          rowId: 1,
          msgGuid: "g",
          chatIdentifier: "+15550100001",
          chatGuid: "c",
          isGroup: false,
          fromHandle: "+15550100001",
          fromMe: false,
          text: "what about the harbour crane?",
          timestampMs: 1_700_000_000_000,
          attachments: [],
          attachmentTranscripts: {},
          service: "iMessage",
          replyToGuid: null,
        },
      ],
      senderLabel: "Sam Example",
      lastInboundMs: null,
      isGroup: false,
      settledNote: "SETTLED-NOTE-HERE",
      autoRecallLines: ["RECALL-LINE-HERE"],
    });
    expect(out).toContain("SETTLED-NOTE-HERE");
    expect(out.indexOf("SETTLED-NOTE-HERE")).toBeLessThan(out.indexOf("RECALL-LINE-HERE"));
  });

  test("a turn asks what its message names, and a check that throws costs it nothing", () => {
    const key = SESSION as never;
    expect(settledNamedIn({ settledNamed: () => "note" }, key, "the crane")).toBe("note");
    expect(settledNamedIn({ settledNamed: () => null }, key, "the crane")).toBeUndefined();
    expect(settledNamedIn({ settledNamed: () => "note" }, key, "  ")).toBeUndefined();
    expect(settledNamedIn({}, key, "the crane")).toBeUndefined();
    const thrower = () => {
      throw new Error("boom");
    };
    expect(settledNamedIn({ settledNamed: thrower }, key, "the crane")).toBeUndefined();
    // And the turn hands the answer to its envelope.
    expect(source("src/channels/turn/lookups.ts")).toMatch(
      /const settledNote = eligible\s*\?\s*settledNamedIn\(/,
    );
    expect(source("src/channels/turn/envelope.ts")).toMatch(/\n\s+settledNote,\n/);
  });

  test("the daemon gives the watch its note and the turn its check", () => {
    const main = source("src/main.ts");
    const watch = main.slice(main.indexOf("startWatch({"));
    expect(watch.slice(0, watch.indexOf("wireRecall("))).toMatch(/\n\s+annotate: settled\.beside,/);
    expect(main).toMatch(/\n\s+settledNamed: settled\.named,/);
    const wired = source("src/boot/wire-settled.ts");
    expect(wired).toMatch(/\n\s+beside: \([^)]*\)[^=]*=> \{\s+const shown = settledBeside\.note\(/);
    expect(wired).toMatch(
      /\n\s+named: \([^)]*\)[^=]*=> \{\s+const shown = settledBeside\.forMessage\(/,
    );
  });
});
