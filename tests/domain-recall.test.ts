import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isLiveProfileChunk } from "../src/memory/auto-recall.ts";
import {
  appendDomainNote,
  lessonCards,
  namesAContact,
  parseSubjectFile,
} from "../src/persona/domains.ts";

describe("lessons Edmund wrote reach a conversation", () => {
  test("domain notes and the SOUL archive are recallable; the live SOUL is not", () => {
    expect(isLiveProfileChunk("self:domains/video-editing.md#0")).toBe(false);
    expect(isLiveProfileChunk("self:archive/SOUL.md#4")).toBe(false);
    expect(isLiveProfileChunk("self:SOUL.md#2")).toBe(true);
  });

  test("live person and group files stay out (they are in the prompt already)", () => {
    expect(isLiveProfileChunk("person:15555550101.md#1")).toBe(true);
    expect(isLiveProfileChunk("group:chat1.md#0")).toBe(true);
    expect(isLiveProfileChunk("person:archive/15555550101.md#1")).toBe(false);
  });
});

describe("a lesson is about the subject, not the person", () => {
  const file = [
    "# video editing",
    "",
    "### Long videos over 15 MB arrive blurry",
    "- **When it applies:** sending a video longer than a minute over iMessage",
    "- **What I learned:** iMessage recompresses anything large; keep it under 15 MB.",
    "- **Outcome:** WORKED — Pat's study videos, 2026-10-06",
    "- **Recorded:** 2026-10-06",
    "",
    "### Another",
    "- **Outcome:** REJECTED",
  ].join("\n");

  test("recall holds the lesson without who it came from", () => {
    const cards = lessonCards(file).map((c) => c.text);
    expect(cards.length).toBe(2);
    expect(cards.join("\n")).not.toContain("Pat");
    expect(cards[0]).toContain(
      "Lesson on video editing (WORKED): Long videos over 15 MB arrive blurry",
    );
    expect(cards[0]).toContain("keep it under 15 MB");
    expect(cards[1]).toContain("(REJECTED): Another");
  });

  test("a source that runs onto a second line is left out with the rest of it", () => {
    const cards = lessonCards(
      [
        "# video editing",
        "",
        "### Keep it short",
        "- **What I learned:** under a minute sends clean.",
        "- **Outcome:** WORKED — Pat's study videos,",
        "  and the ones Pat sent the week after",
        "- **Recorded:** 2026-10-06",
      ].join("\n"),
    );
    expect(cards.length).toBe(1);
    expect(cards[0]!.text).not.toContain("Pat");
    expect(cards[0]!.recorded).toBe("2026-10-06");
  });

  test("phone numbers and emails are refused before anything is written", () => {
    const base = {
      domain: "video editing",
      title: "Keep long videos under 15 MB",
      applies: "iMessage video sends",
      learned: "Anything larger is recompressed and arrives blurry.",
      outcome: "worked" as const,
    };
    expect(() => appendDomainNote({ ...base, source: "+1 555 555 0101" })).toThrow(/by role/);
    expect(() => appendDomainNote({ ...base, learned: "ask pat@example.com first" })).toThrow(
      /by role/,
    );
  });

  // A date is not a phone number. Until 2026-12-04 the guard was any run of
  // ten digits and separators: all 14 lessons it refused in ten days were
  // refused for a date or a time, and none for a contact detail.
  test("a date, a time, an address on the network and a version are not contact details", () => {
    for (const text of [
      "recorded on 2026-11-26",
      "the job ran at 2026-12-01T10:14:59Z and again 2026-12-01 10:15:02",
      "the printer answers on 192.168.1.250 port 8883",
      "works on 2.1.332 and 14.2.1, not on 1.3.9",
      "the row's stamp was 1796412021421",
      "1080x1920 at 30 fps, 15 MB, 0500 series ends 000A",
      "about 40.194, -76.335",
    ]) {
      expect(namesAContact(text)).toBe(false);
    }
  });

  test("a phone number in any common shape and an email address still are", () => {
    for (const text of [
      "text +1 555 555 0101 first",
      "call (555) 555-0101",
      "5555550101 is the desk",
      "555.555.0101",
      "ask pat@example.com",
      // A DM's sandbox folder is named for the person's number: 14 of the 16
      // lessons on disk that hold a number hold it this way.
      "the script is in sandbox/dm_15555550101/reel",
    ]) {
      expect(namesAContact(text)).toBe(true);
    }
  });

  test("a number or an address already in a file does not reach recall", () => {
    const cards = lessonCards(
      [
        "# video editing",
        "",
        "### The reel script",
        "- **When it applies:** rebuilding the reel on 2026-10-07",
        "- **What I learned:** it lives in sandbox dm_15555550101, and pat@example.com has the brief. Row 1796412021421 is the last good one.",
        "- **Outcome:** WORKED",
        "- **Recorded:** 2026-10-07",
      ].join("\n"),
    );
    expect(cards[0]!.text).not.toContain("15555550101");
    expect(cards[0]!.text).not.toContain("pat@example.com");
    expect(cards[0]!.text).toContain("sandbox dm_[number left out]");
    // What is not a contact detail is left as written.
    expect(cards[0]!.text).toContain("2026-10-07");
    expect(cards[0]!.text).toContain("1796412021421");
  });
});

describe("a subject file is read as its lessons, whatever shape a block is in", () => {
  const file = [
    "# kitchen lists",
    "",
    "_What I've learned about this subject in practice — what worked, what got",
    "rejected, and with whom. Indexed globally, so it surfaces in any conversation._",
    "",
    "A line somebody added above the lessons.",
    "",
    "### By the tool",
    "- **When it applies:** always",
    "- **What I learned:** one line.",
    "- **Outcome:** MIXED — somebody",
    "- **Recorded:** 2026-11-01",
    "",
    "### Continued by hand",
    "- **When it applies:** a list",
    "- **What I learned:** first line",
    "  1. second line",
    "",
    "  2. third line, after a gap",
    "- **Outcome:** WORKED",
    "- **Recorded:** 2026-11-02",
    "trailing words under the block",
    "",
    "### No date and a sentence for an outcome",
    "- **What I learned:** still a lesson.",
    "- **Outcome:** Set aside for now",
    "",
    "### Only a title",
    "",
  ].join("\n");

  test("every block is one lesson, and the standard note is not one", () => {
    const parsed = parseSubjectFile(file);
    expect(parsed.subject).toBe("kitchen lists");
    expect(parsed.lessons.map((l) => l.title)).toEqual([
      "By the tool",
      "Continued by hand",
      "No date and a sentence for an outcome",
      "Only a title",
    ]);
    expect(parsed.preamble).toBe("A line somebody added above the lessons.");
  });

  test("lines that continue a field stay with it, and lines that belong to none are kept", () => {
    const [, byHand, noDate] = parseSubjectFile(file).lessons;
    expect(byHand!.learned).toBe("first line\n  1. second line\n  2. third line, after a gap");
    expect(byHand!.loose).toEqual(["trailing words under the block"]);
    expect(byHand!.recorded).toBe("2026-11-02");
    expect(noDate!.recorded).toBeNull();
    expect(noDate!.outcome).toBe("Set aside for now");
  });

  test("nothing a person wrote is missing from what recall holds, but for who it came from", () => {
    const held = lessonCards(file)
      .map((c) => c.text)
      .join("\n")
      .replace(/\s+/g, " ");
    for (const words of [
      "A line somebody added above the lessons.",
      "By the tool",
      "one line.",
      "first line",
      "1. second line",
      "2. third line, after a gap",
      "trailing words under the block",
      "still a lesson.",
      "Set aside for now",
      "Only a title",
    ]) {
      expect(held).toContain(words);
    }
    expect(held).not.toContain("somebody —");
    expect(held).not.toContain("— somebody");
    expect(lessonCards(file).length).toBe(5);
  });
});
