import type { Config } from "../../../src/config/config.ts";
import { CronStore } from "../../../src/cron/store.ts";
import { nextActiveStartMs } from "../../../src/ghost/budget.ts";
import { GhostPrefsStore } from "../../../src/ghost/prefs.ts";
import { editionAudience } from "../../../src/ideation/edition.ts";
import type { PageCheck } from "../../../src/ideation/page-check.ts";
import { publishIdeation } from "../../../src/ideation/publish.ts";
import { heldPage, ideationReadyMessage } from "../../../src/ideation/settle.ts";
import { type IdeationStore, newIdeationId } from "../../../src/ideation/store.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { ContactBook } from "../../../src/sessions/contacts.ts";
import {
  chatIdFromKey,
  dmKeyFor,
  isGroupSession,
  isSmsSession,
} from "../../../src/sessions/key.ts";
import { smsKeyFor } from "../../../src/sms/session.ts";
import { easternDate } from "../../../src/util/clock.ts";
import { target } from "./collect.ts";
import { linkText } from "./render.ts";
import { type Story, type Year, references } from "./story.ts";

export type ApprovalTiming = "reply" | "direct" | "now";

type Delivery = {
  store: IdeationStore;
  check: (html: string) => Promise<PageCheck>;
  config: Config;
  data: Year;
  story: Story;
  file: string;
  html: string;
  image: Buffer;
  icon: Buffer;
  now: number;
  when: ApprovalTiming;
};

// Reserve the annual edition before any asynchronous work. The regular
// ideation observer handles reply offers, landed-link checks and erasure.
export async function queue(d: Delivery) {
  const { config, store, data, story, now } = d;
  const dir = config.paths.data_dir;
  const key = data.sessionKey;
  const contacts = new ContactBook(config.contacts);
  if (!config.shelf.origin.startsWith("https://") || target(config, key, contacts) !== key)
    throw new Error("A configured, eligible page recipient and HTTPS page host are required.");
  const verifyAudience = () => {
    const chat =
      isGroupSession(key) && !isSmsSession(key) ? new ChatDb(config.paths.chat_db) : undefined;
    try {
      if (
        editionAudience(dir, key, chat, d.when === "reply" ? "reply" : "direct") !== data.audience
      )
        throw new Error("The audience changed. Review a new draft.");
    } finally {
      chat?.close();
    }
  };
  verifyAudience();
  let atMs: number | null = null;
  if (d.when !== "reply") {
    const prefs = new GhostPrefsStore(dir);
    try {
      const p = prefs.get(key);
      if (!p?.enabled || !config.brown_nose.enabled)
        throw new Error("Proactive delivery is unavailable.");
      atMs = d.when === "now" ? now : nextActiveStartMs(p, now + 60000);
      if (!atMs) throw new Error("No available delivery window.");
    } finally {
      prefs.close();
    }
  }
  const threadKey = `wrapped-${data.year}`;
  const ids = references(story);
  const days = [
    ...new Set(
      data.lines.filter((m) => ids.includes(m.id)).map((m) => easternDate(new Date(m.at))),
    ),
  ].sort();
  const id = newIdeationId();
  const preview = linkText(story, data.year, isGroupSession(key));
  store.db
    .transaction(() => {
      const handle = contacts.canon(chatIdFromKey(key));
      const keys = isGroupSession(key)
        ? [key]
        : [key, dmKeyFor(handle), ...contacts.aliasesFor(handle).map(smsKeyFor)];
      if (
        keys.some(
          (k) =>
            store.lastForThread(k, threadKey) ||
            store.db
              .query(
                "SELECT 1 FROM ideations WHERE session_key=? AND thread_key=? AND delivered_ms IS NOT NULL",
              )
              .get(k, threadKey),
        )
      )
        throw new Error("This edition already exists.");
      if (heldPage(store, key, now))
        throw new Error("Another page is already waiting for this person.");
      store.create({
        id,
        sessionKey: key,
        threadKey,
        thread: story.project.name,
        title: preview.title,
        pitch: story.invitation,
        why: "A few moments from the year, chosen for them.",
        brief: `edition/${data.audience}`,
        evidence: ids,
        days,
        createdMs: now,
      });
    })
    .immediate();
  try {
    const result = await publishIdeation(
      {
        store,
        dataDir: dir,
        origin: config.shelf.origin,
        card: {
          description: preview.description,
          alt: preview.alt,
          sourceHtml: d.html,
          image: d.image,
          icon: d.icon,
        },
        check: d.check,
      },
      id,
      d.file,
      now,
    );
    if (!result.ok) throw new Error(result.problems.join("\n"));
    const row = store.get(id);
    if (!row?.url) throw new Error("Page could not be hosted.");
    verifyAudience();
    if (!store.markAnnounced(id, now)) throw new Error("This page is no longer available.");
    if (atMs !== null) {
      const jobs = new CronStore(dir);
      try {
        jobs.create({
          sessionKey: key,
          systemEvent: ideationReadyMessage(row, isGroupSession(key) ? "this group" : story.name),
          schedule: { kind: "once", atMs },
          harnessWritten: true,
        });
      } finally {
        jobs.close();
      }
    }
    return atMs;
  } catch (e) {
    store.withdraw(id, "Wrapped handoff failed");
    throw e;
  }
}
