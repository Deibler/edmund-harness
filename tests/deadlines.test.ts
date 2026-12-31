import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore } from "../src/cron/store.ts";
import {
  DEADLINE_PREFIX,
  DEADLINE_SHARED_MAX,
  deadlineDue,
  deadlineNames,
  parseOutput,
  sameCommitment,
  scheduleDeadlines,
} from "../src/persona/maintainer.ts";
import type { SessionKey } from "../src/sessions/key.ts";

const dir = mkdtempSync(join(tmpdir(), "deadlines-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const session = "dm:+15555550101" as SessionKey;
// 2026-11-01 12:00 UTC, a Sunday, after daylight saving ended.
const now = Date.UTC(2026, 10, 1, 12, 0);

describe("a dated commitment gets a turn that drafts it", () => {
  test("the note pass reports deadlines and drops undated ones", () => {
    const parsed = parseOutput(
      JSON.stringify({
        notes: [],
        deadlines: [
          { what: "grant application", due: "2026-11-13", deliverable: "the form answers" },
          { what: "something soon", due: "next week", deliverable: "x" },
        ],
        full_rewrite: null,
        reason: "",
      }),
      ["open-items"],
    );
    expect(parsed?.deadlines).toEqual([
      { what: "grant application", due: "2026-11-13", deliverable: "the form answers" },
    ]);
  });

  test("scheduled for 10:00 Eastern the day before, once", () => {
    const store = new CronStore(dir);
    try {
      const d = [{ what: "grant application", due: "2026-11-13", deliverable: "the form answers" }];
      expect(scheduleDeadlines(store, session, d, now)).toBe(1);
      expect(scheduleDeadlines(store, session, d, now)).toBe(0);
      const jobs = store
        .listActive(session)
        .filter((j) => j.systemEvent.startsWith(DEADLINE_PREFIX));
      expect(jobs).toHaveLength(1);
      // 2026-11-12 10:00 EST = 15:00 UTC. The requested time, not nextFireMs:
      // the store moves a time already past on the real clock up to now, so
      // asserting nextFireMs made this test fail once that date went by.
      expect(jobs[0]?.schedule).toEqual({ kind: "once", atMs: Date.UTC(2026, 10, 12, 15, 0) });
      expect(jobs[0]?.systemEvent).toContain("Draft the form answers now");
      expect(jobs[0]?.systemEvent).toContain("KEEP_QUIET");
    } finally {
      store.close();
    }
  });

  test("past deadlines are skipped; one due today fires within the hour", () => {
    const store = new CronStore(mkdtempSync(join(dir, "b-")));
    try {
      expect(
        scheduleDeadlines(
          store,
          session,
          [{ what: "old thing", due: "2026-10-01", deliverable: "" }],
          now,
        ),
      ).toBe(0);
      expect(
        scheduleDeadlines(
          store,
          session,
          [{ what: "reply to the vendor", due: "2026-11-01", deliverable: "the reply" }],
          now,
        ),
      ).toBe(1);
      const job = store.listActive(session)[0];
      expect(job?.schedule).toEqual({ kind: "once", atMs: now + 60 * 60_000 });
    } finally {
      store.close();
    }
  });

  test("both maintainer paths schedule them", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src/persona/maintainer.ts"), "utf8");
    expect(
      src.match(/scheduleDeadlines\(deps\.crons, sessionKey, parsed\.deadlines\)/g)?.length,
    ).toBe(2);
    const wiring = readFileSync(join(import.meta.dir, "..", "src/boot/wire-observers.ts"), "utf8");
    expect(wiring).toMatch(/const maintenanceDeps: MaintenanceDeps = \{[^}]*\bcrons\b/);
    expect(wiring).toContain("new PersonMaintainer(maintenanceDeps)");
  });
});

/**
 * One commitment, one turn. The note pass names a commitment in new words
 * every time it sees it, and a turn that has fired is no longer waiting, so
 * matching words against the waiting jobs gave one commitment up to 14 turns.
 */
describe("a commitment is drafted once", () => {
  const fresh = (name: string) => new CronStore(mkdtempSync(join(dir, `${name}-`)));
  const waiting = (store: CronStore) =>
    store.listActive(session).filter((j) => j.systemEvent.startsWith(DEADLINE_PREFIX));
  const grant = { what: "grant application", due: "2026-11-13", deliverable: "the form answers" };

  test("the same commitment in other words gets no second turn", () => {
    const store = fresh("reworded");
    try {
      expect(scheduleDeadlines(store, session, [grant], now)).toBe(1);
      for (const what of [
        "Grant application due to the county office",
        "County grant application (Fri Nov 13, 2026)",
        "Check in on whether the grant application was emailed",
      ]) {
        expect(scheduleDeadlines(store, session, [{ ...grant, what }], now)).toBe(0);
      }
      expect(waiting(store)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("nor once its turn has fired, or been cancelled", () => {
    const store = fresh("fired");
    try {
      scheduleDeadlines(store, session, [grant], now);
      const job = waiting(store)[0];
      if (!job) throw new Error("no job");
      store.markFired(job, now + 1000);
      expect(waiting(store)).toHaveLength(0);
      expect(
        scheduleDeadlines(store, session, [{ ...grant, what: "the grant application" }], now),
      ).toBe(0);
      expect(waiting(store)).toHaveLength(0);

      const other = { what: "rent renewal letter", due: "2026-11-20", deliverable: "the letter" };
      scheduleDeadlines(store, session, [other], now);
      const second = waiting(store)[0];
      if (!second) throw new Error("no job");
      store.cancel(second.id);
      expect(scheduleDeadlines(store, session, [other], now)).toBe(0);
      expect(waiting(store)).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test("named twice in one pass, it is still one turn", () => {
    const store = fresh("onepass");
    try {
      expect(
        scheduleDeadlines(
          store,
          session,
          [grant, { ...grant, what: "County grant application, form answers" }],
          now,
        ),
      ).toBe(1);
      expect(waiting(store)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("the same words due another day are another commitment", () => {
    const store = fresh("otherday");
    try {
      scheduleDeadlines(store, session, [grant], now);
      expect(scheduleDeadlines(store, session, [{ ...grant, due: "2026-12-11" }], now)).toBe(1);
      expect(waiting(store)).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("a different commitment due the same day joins the waiting turn", () => {
    const store = fresh("joined");
    try {
      scheduleDeadlines(store, session, [grant], now);
      const before = waiting(store)[0];
      const vet = {
        what: "vet records for the kennel",
        due: "2026-11-13",
        deliverable: "the email to the vet",
      };
      expect(scheduleDeadlines(store, session, [vet], now)).toBe(1);
      const jobs = waiting(store);
      expect(jobs).toHaveLength(1);
      const job = jobs[0];
      expect(job?.id).not.toBe(before?.id);
      expect(job?.schedule).toEqual(before?.schedule as never);
      expect(deadlineNames(job?.systemEvent ?? "")).toEqual([
        "grant application",
        "vet records for the kennel",
      ]);
      expect(job?.systemEvent).toContain("Draft the form answers now");
      expect(job?.systemEvent).toContain("draft the email to the vet too");
      expect(deadlineDue(job?.systemEvent ?? "")).toBe("2026-11-13");
      // And either of them, said again, is still known.
      expect(scheduleDeadlines(store, session, [vet, grant], now)).toBe(0);
      expect(
        scheduleDeadlines(store, session, [{ ...vet, what: "Kennel needs the vet records" }], now),
      ).toBe(0);
      expect(waiting(store)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("and gets a turn of its own when that day's turn has already fired", () => {
    const store = fresh("afterfire");
    try {
      scheduleDeadlines(store, session, [grant], now);
      const job = waiting(store)[0];
      if (!job) throw new Error("no job");
      store.markFired(job, now + 1000);
      const vet = { what: "vet records for the kennel", due: "2026-11-13", deliverable: "" };
      expect(scheduleDeadlines(store, session, [vet], now)).toBe(1);
      expect(deadlineNames(waiting(store)[0]?.systemEvent ?? "")).toEqual([
        "vet records for the kennel",
      ]);
    } finally {
      store.close();
    }
  });

  test("a shared turn carries a bounded number of commitments", () => {
    const store = fresh("bounded");
    try {
      const things = [
        "grant application",
        "vet records",
        "passport photos",
        "school form",
        "tax estimate",
        "boat registration",
      ];
      for (const what of things) {
        scheduleDeadlines(store, session, [{ what, due: "2026-11-13", deliverable: "" }], now);
      }
      const jobs = waiting(store);
      expect(jobs).toHaveLength(1);
      expect(deadlineNames(jobs[0]?.systemEvent ?? "")).toHaveLength(DEADLINE_SHARED_MAX);
    } finally {
      store.close();
    }
  });

  test("another conversation's deadline is not this one's", () => {
    const store = fresh("sessions");
    try {
      scheduleDeadlines(store, session, [grant], now);
      const other = "dm:+15555550102" as SessionKey;
      expect(scheduleDeadlines(store, other, [grant], now)).toBe(1);
    } finally {
      store.close();
    }
  });

  test("what counts as the same commitment", () => {
    expect(
      sameCommitment(
        "Mums frost check for the weekend cold",
        "Check the mums' frost forecast on Friday",
      ),
    ).toBe(true);
    expect(
      sameCommitment(
        "Deliver the January 2027 planning deck",
        "Finish the planning deck for the Jan 21 talk",
      ),
    ).toBe(true);
    // A year, a weekday and a time are not what a commitment is about.
    expect(
      sameCommitment("Dentist at 11am Friday 2027", "Rink booking for Friday 11am, 2027"),
    ).toBe(false);
    expect(sameCommitment("Knee check-in", "Follow-up call to the body shop")).toBe(false);
    // Two things for one person share the name and nothing else.
    expect(sameCommitment("Knee check-in with Robin", "Robin's birthday card")).toBe(false);
    expect(sameCommitment("Dentist", "Dentist cleaning, bring the insurance card")).toBe(true);
    expect(
      sameCommitment("Passport appointment at the post office", "Grab hot chocolate supplies"),
    ).toBe(false);
  });

  test("a job is listed in every state, for its own conversation and prefix only", () => {
    const store = fresh("listing");
    try {
      scheduleDeadlines(store, session, [grant], now);
      const job = waiting(store)[0];
      if (!job) throw new Error("no job");
      store.markFired(job, now + 1000);
      store.create({
        sessionKey: session,
        systemEvent: `Reminder that mentions ${DEADLINE_PREFIX} later on`,
        schedule: { kind: "once", atMs: now + 5000 },
      });
      store.create({
        sessionKey: "dm:+15555550102",
        systemEvent: `${DEADLINE_PREFIX} someone else's — due 2026-11-13.`,
        schedule: { kind: "once", atMs: now + 5000 },
      });
      const listed = store.listByEventPrefix(session, DEADLINE_PREFIX);
      expect(listed.map((j) => j.status)).toEqual(["done"]);
      // `_` and `%` in a prefix are themselves, not wildcards.
      expect(store.listByEventPrefix(session, "_Deadline]")).toHaveLength(0);
      expect(store.listByEventPrefix(session, "%")).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
