import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { DEFAULT_ACTIVE_HOURS_DM, GhostPrefsStore } from "../../../src/ghost/prefs.ts";
import type { PageCheck } from "../../../src/ideation/page-check.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { ContactBook } from "../../../src/sessions/contacts.ts";
import { StateStore } from "../../../src/sessions/store.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { homeWallClockMs } from "../../../src/util/clock.ts";
import { chapters } from "../src/scenes.ts";
import type { Story } from "../src/story.ts";

export const dm = "imessage:dm:+15550102001";
export const group = "imessage:group:iMessage;+;chat123";
export const sms = "sms:dm:+15550102002";
export const year = 2023;
export const now = Date.now();
export const book = new ContactBook([]);
export let root: string;
export let config: Config;
export let chat: ChatDb;
export let db: Database;
export const assessment = {
  discovery: "They set the start from a walker’s point of view.",
  tension: "The shortest path skips the creek.",
  practicalDifference: "A walk would tell them which route to draw.",
};
export const reflectionNotes = {
  observations: [
    {
      pattern: "They looked up the creek",
      alternative: "Checking a date",
      distinction: "Checking the course",
      ids: [2, 7],
    },
    {
      pattern: "They widened a path",
      alternative: "Shorter trip",
      distinction: "Room for a bike",
      ids: [5, 10],
    },
  ],
  candid: {
    pattern: "The shortcut skips the creek",
    alternative: "A commuter route",
    distinction: "Considering the view",
    ids: [4, 7],
  },
  advice: {
    situation: "Choosing a route",
    choice: "Walk it",
    whyItFits: "Check the view",
    beyondThisExample: "Allow room for a detour when you plan a trip.",
    whenToLeaveItAlone: "A time limit",
    ids: [5, 11, 7],
  },
  poorFit: "Private editorial observation for the writer.",
};
export const story: Story = {
  name: "Sam",
  portrait: {
    line: "You leave room on the map for the next person to find a way across.",
    ids: [2, 10],
  },
  greeting: null,
  opening: {
    id: 1,
    text: "Can we draw a map?",
    caption: "Our first rough draft",
    context: "The creek was missing from the trail guide.",
  },
  connection: {
    title: "The bridge in pencil",
    thought: "You checked the creek in the old atlas before drawing the bike path.",
  },
  topics: [
    {
      icon: "book",
      title: "Field guides",
      line: "You checked the creek against an old atlas.",
      ids: [2, 3],
    },
    { icon: "maker", title: "Pencil marks", line: "The bridge moved three times.", ids: [4, 5] },
    { icon: "outdoors", title: "New paths", line: "You added a path for bikes.", ids: [6, 7] },
  ],
  project: {
    name: "Trail map",
    title: "A map for the whole park",
    meaning: "A pencil sketch grew into a guide you could follow from the library.",
    events: [1, 4, 7, 10].map((id) => ({
      id,
      text: "Another path made it onto the map.",
      excerpt: id === 1 ? null : `Work on the map ${id}`,
    })),
  },
  closing: {
    id: 11,
    returnId: 1,
    refrain: "Back to the creek.",
    text: "They took the map home",
    caption: "A good day",
    note: "You kept a copy for the little library.",
    wish: "Here’s to new paths next year.",
  },
  reflections: {
    insights: [
      {
        title: "The creek moved first",
        body: "You returned to the atlas when it was time to draw the path.",
        ids: [2, 7],
      },
      {
        title: "A pencil gave way to a bike",
        body: "You started with a way across. Later you asked who could use it.",
        ids: [5, 10],
      },
    ],
    unseen: {
      title: "A place to begin",
      body: "You left a starting point for the next walker.",
      turn: "I can see the care that took.",
      ids: [2, 10],
    },
    candid: {
      title: "The bend is worth keeping",
      body: "Every shortcut you drew missed the creek.",
      turn: "I’d keep a longer route for the view.",
      ids: [4, 7],
    },
    advice: {
      title: "Walk it with the map",
      body: "The bridge moved three times.",
      turn: "Try following the map from the library first.",
      ids: [5, 11, 7],
    },
  },
  preview: {
    chapter: "project",
    hook: "The creek map",
    description: "I made this for the days you spent drawing every bend in the creek.",
    alt: "A folded map with a trail winding across it.",
  },
  invitation: "I found the first version of your map.",
};
export const sceneOrder = chapters(story).map((item) => item.chapter);
export const plan = {
  findings: [
    { observation: "The map returned", alternative: "Only the path changed", evidence: [1, 5, 10] },
  ],
  openingDetail: "A missing creek",
  connection: "Drawing a map for the library",
  complication: "The footbridge moved",
  invitation: "Walk the route",
  lastImage: "The atlas",
};
export function directedReply(instruction: string) {
  if (instruction.startsWith("Study the person")) return reflectionNotes;
  if (
    instruction.startsWith("As this conversation’s Edmund") ||
    instruction.startsWith("As this conversation's Edmund")
  ) {
    if (instruction.includes("resolve the investigations"))
      return {
        throughline: plan.connection,
        stop: false,
        followUp: null,
        decisions: [{ use: false, instruction: "Leave out" }],
      };
    return { assignments: [{ question: "Did the creek move?", leads: [1] }] };
  }
  if (instruction.startsWith("Investigate this one question"))
    return { finding: "The paper changed", limitation: "No dates", ids: [1] };
  if (instruction.startsWith("Try to refute")) return { verdict: "discard", reason: "No evidence" };
}

export const illustratedMap = () => ({
  scenes: [1, 3, 4, 2, 2, 4, 5, 11, 5, 10, 1, 4, 7, 10].map((id, i) => ({
    id,
    subject: "The map and its paths",
    colors: ["#338681", "#b45842"],
    shapes: [
      [1, "M45 145 L330 140 L363 156 L90 171 Z"],
      [6, "M65 36 L177 12 L235 40 L341 20 L327 154 L60 148 Z"],
      [2, "M178 13 L234 40 V145 L170 145 Z"],
      [4, `M82 76 Q${107 + 10 * i} 40 195 87 L300 135 L288 138 L130 76 Z`],
      [3, "M253 63 H280 V97 H254 Z"],
      [0, "M70 113 Q192 177 334 68"],
    ],
  })),
});
export const exampleJpeg = () =>
  new Bun.Image(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
      "base64",
    ),
  )
    .resize(1200, 630, { fit: "fill" })
    .jpeg()
    .buffer();
export const exampleIcon = async () =>
  new Bun.Image(await exampleJpeg()).resize(180, 180, { fit: "fill" }).png().buffer();
export const check = async (): Promise<PageCheck> => ({
  ok: true,
  problems: [],
  screenshot: null,
  pageHeight: 100,
  screens: [],
  density: null,
});
export const groupStory = () =>
  JSON.parse(
    JSON.stringify(story, (k, v) =>
      k === "id" || k === "returnId" ? v + 100 : k === "ids" ? v.map((n: number) => n + 100) : v,
    ),
  ) as Story;
export const person = "+15550102001";
export function message(id: number, room: number, at: number, own: boolean, text: string) {
  db.run("INSERT INTO message VALUES (?,?,?,?,null,0,0,0)", [
    id,
    (at - ChatDb.APPLE_EPOCH_MS) * 1e6,
    Number(own),
    text,
  ]);
  db.run("INSERT INTO chat_message_join VALUES (?,?)", [room, id]);
}
/** A year of messages, sessions and settings, made anew for every test of the file. */
export function inItsOwnWorld(): void {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wrapped-"));
    config = {
      paths: { data_dir: root, chat_db: join(root, "chat.db") },
      contacts: [],
      identity: { names: ["Edmund"] },
      allowlist: { dm: [person, "+15550102002"], groups: ["iMessage;+;chat123"] },
      security: { model_host_access: "full" },
      sms: { enabled: true },
      memory_recall: { enabled: false, index_db: "recall.sqlite" },
      ideation: { enabled: true, people: ["*"] },
      announcements: { window_days: 30, min_active_days: 12, min_tenure_days: 21 },
      shelf: { origin: "https://example.com" },
      brown_nose: { enabled: true },
    } as unknown as Config;
    const state = new StateStore(root);
    const prefs = new GhostPrefsStore(root);
    for (const key of [dm, group, sms]) {
      state.upsertSession({
        sessionKey: key,
        chatGuid: key.split(":").slice(2).join(":"),
        isGroup: Number(key === group),
        lastInboundMs: now,
        lastOutboundMs: now,
        claudeSessionId: null,
      });
      prefs.upsert(key, {
        defaultsIfNew: {
          enabled: true,
          activeHours: DEFAULT_ACTIVE_HOURS_DM,
          timezone: "America/New_York",
          weeklyCap: 3,
        },
      });
    }
    prefs.close();
    state.close();
    new SmsStore(root).close();
    db = new Database(config.paths.chat_db);
    db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE chat (rowid INTEGER PRIMARY KEY,style INT,guid TEXT);
 CREATE TABLE handle (rowid INTEGER PRIMARY KEY,id TEXT);
 CREATE TABLE chat_handle_join(chat_id INTEGER,handle_id INTEGER);
 CREATE TABLE chat_message_join(chat_id INTEGER,message_id INTEGER);
 CREATE TABLE message(rowid INTEGER PRIMARY KEY,date INTEGER,is_from_me INTEGER,text TEXT,attributedBody BLOB,associated_message_type INTEGER,item_type INTEGER,date_retracted INTEGER);
 INSERT INTO handle VALUES (1,'+15550102001'),(2,'+15550102002');
 INSERT INTO chat VALUES (1,45,'any;-;+15550102001'),(2,43,'iMessage;+;chat123');
 INSERT INTO chat_handle_join VALUES (1,1),(2,1),(2,2);`);
    for (const room of [1, 2]) {
      const offset = (room - 1) * 100;
      for (let m = 1; m <= 12; m++)
        message(
          offset + m,
          room,
          homeWallClockMs(year, m, 12, 10),
          false,
          (room === 2 ? "Edmund, " : "") +
            (m === 1 ? story.opening.text : m === 11 ? story.closing.text : `Work on the map ${m}`),
        );
      for (let i = 0; i < 26; i++)
        message(offset + 20 + i, room, now - (i + 1) * 86400000, false, "Edmund hello");
    }
    message(64, 1, homeWallClockMs(year, 2, 2), false, "Only in my private chat");
    message(65, 2, homeWallClockMs(year, 2, 2), false, "Only among the humans");
    message(66, 1, homeWallClockMs(year, 2, 2), true, "Only the assistant said this");
    chat = new ChatDb(config.paths.chat_db);
  });
  afterEach(() => {
    chat.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
}
