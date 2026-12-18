import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { profileHandle } from "../src/model/context.ts";
import { groupFilePath } from "../src/model/persona.ts";
import { renderSubject } from "../src/model/subject.ts";
import { GROUP_READ_HINT, PERSON_READ_HINT } from "../src/model/system-prompt.ts";
import { subjectPathForSession } from "../src/persona/after-compaction.ts";
import { coverageBySection, lineInView } from "../src/persona/in-view.ts";
import { chatIdFromKey, profileIdFromKey } from "../src/sessions/key.ts";
import { skillStanding } from "../src/skills/standing.ts";

test("the canonical DM remains the same for phone, alias, schedule and proactive inputs", () => {
  const sessionKey = "imessage:dm:+15550100002";
  for (const senderHandle of ["p:+15550100002", "alias@example.com", null]) {
    expect(profileHandle({ sessionKey, senderHandle })).toBe("+15550100002");
  }
  expect(
    profileHandle({
      sessionKey,
      senderHandle: null,
      guest: { tier: "keyed-guest", campaignContextPath: null, loadout: "guest" },
    }),
  ).toBeNull();
  expect(
    profileHandle({ sessionKey: "sms:group:CH12345", senderHandle: "+15550100002" }),
  ).toBeNull();
  const key = "sms:group:CH12345";
  expect(chatIdFromKey(key)).toBe("CH12345");
  expect(profileIdFromKey(key)).toBe("sms:CH12345");
  expect(subjectPathForSession(key)).toBe(groupFilePath("sms:CH12345"));
  expect(basename(subjectPathForSession(key)!)).toBe("sms-ch12345.md");
});

test("an empty legacy SMS scaffold cannot displace the group's populated file", () => {
  const dir = mkdtempSync(join(tmpdir(), "sms-group-profile-"));
  const guid = "sms:CH12345";
  const current = join(dir, "sms-ch12345.md");
  const old = join(dir, "ch12345.md");
  const empty =
    "# Group\n- **Chat GUID:** CH12345\n- **First seen:** 2026-12-18\n## Shared History\n_(Dated group-level events worth remembering. Append here.)_\n";
  try {
    expect(groupFilePath(guid, dir)).toBe(current);
    writeFileSync(old, empty);
    writeFileSync(current, "# Group\n## Plans\nNew notes");
    expect(groupFilePath(guid, dir)).toBe(current);
    writeFileSync(old, `${empty}- Old notes\n`);
    expect(groupFilePath(guid, dir)).toBe(old);
    writeFileSync(current, empty);
    expect(groupFilePath(guid, dir)).toBe(old);
    expect(readFileSync(current, "utf8")).toBe(empty);
    expect(readFileSync(old, "utf8")).toContain("Old notes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const group of [true, false]) {
  test(`receipt and coverage agree with the actual ${group ? "group" : "personal"} prompt across the byte boundary`, () => {
    const notes = Array.from(
      { length: 15 },
      (_, i) => `- **2026-12-01** — ${i} café ${"x".repeat(100)}`,
    );
    const body = ["# Sam", "## Open Items", ...notes, ""].join("\n");
    const hint = group ? GROUP_READ_HINT : PERSON_READ_HINT;
    const seen = new Set<boolean>();
    for (let budget = 700; budget < 1800; budget += 7) {
      const rendered = renderSubject(body.trim(), budget, hint).split("\n");
      const line = notes[9]!;
      const shown = rendered.includes(line);
      seen.add(shown);
      expect(lineInView(body, line, budget, group).shown).toBe(shown);
      expect(coverageBySection(body, budget, group)[0]?.shown).toBe(
        notes.filter((l) => rendered.includes(l)).length,
      );
    }
    expect(seen.size).toBe(2);
  });
}

test("a skill used by one fresh job stays available to the conversation and the next job", () => {
  const input = {
    events: [{ skill: "bake", session: "chat", freshRun: "run1", at_ms: 100, v: "v1" }],
    session: "chat",
    skill: "bake",
    current: { v: "v1", sinceMs: 0 },
    restartMs: 0,
  };
  expect(skillStanding({ ...input, freshRun: "run1" }).state).toBe("current");
  expect(skillStanding(input).state).toBe("never");
  expect(skillStanding({ ...input, freshRun: "run2" }).state).toBe("never");
});
