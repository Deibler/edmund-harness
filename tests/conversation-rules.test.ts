import { describe, expect, test } from "bun:test";
import type { ToolContext } from "../src/mcp/context.ts";
import { callTools } from "../src/mcp/tools/calls.ts";
import { contactsTools } from "../src/mcp/tools/contacts.ts";
import { memoryTools } from "../src/mcp/tools/memory.ts";
import { messageTools } from "../src/mcp/tools/message.ts";
import { buildSystemPrompt } from "../src/model/system-prompt.ts";

const prompt = (isGroup: boolean, senderLabel = "Riley") =>
  buildSystemPrompt({
    senderLabel,
    senderHandle: null,
    isGroup,
    sandboxPath: "/tmp/conversation-test",
  });

const ctx = { config: { facetime: { enabled: true } } } as ToolContext;
const tools = [
  ...messageTools(ctx),
  ...contactsTools(ctx),
  ...memoryTools(ctx),
  ...callTools(ctx, () => []),
];
const description = (name: string) => tools.find((t) => t.name === name)!.description;

describe("conversation guidance agrees across the prompt and tool schemas", () => {
  test("acknowledge substantial live work first without delaying urgent advice", () => {
    for (const p of [prompt(false), prompt(true)]) {
      expect(p).toContain("acknowledge it once BEFORE starting");
      expect(p).toContain("task already acknowledged");
      expect(p).toContain("urgent warning comes first");
      expect(p).not.toContain("Skip routine acknowledgments");
    }
    expect(description("send_message")).toContain("one short sentence before starting");
  });

  test("send the result once and keep routine work quiet", () => {
    const p = prompt(false);
    const send = description("send_message");
    expect(p).toContain("Do routine lookups quietly");
    expect(p).toContain("Give a recent joke a rest");
    expect(p).toContain("Preserve requested detail");
    for (const text of [p.slice(p.indexOf("# Tools")), send]) {
      expect(text).toContain("KEEP_QUIET");
      expect(text).toContain("requested update");
      expect(text).not.toMatch(/on it, (?:gimme a )?sec/i);
    }
    expect(p).toContain("KEEP_DRAFT");
    expect(send).toContain("urgent warning");
  });

  test("recaps cover the requested interval and stay sender-stable", () => {
    const group = prompt(true);
    expect(group === prompt(true, "Jordan")).toBe(true);
    expect(group).toContain("requested time span beyond the active thread");
    expect(group).toContain("distinct events, decisions and open questions");
    expect(group).toContain("Distinguish what happened from why");
    expect(prompt(false)).not.toContain("requested time span beyond the active thread");
  });

  test("check corrections and attribute durable notes to actual evidence", () => {
    expect(prompt(false)).toContain("Apply corrections to the original request");
    expect(prompt(true)).toContain("what they actually said");
    expect(description("remember_about_self")).toContain("run records");
  });

  // Both halves are needed: without the first, every ache gets an ER what-if;
  // without the second, a quieter rule could go quiet on a stroke.
  test("health advice fits what was reported and still names real emergencies", () => {
    for (const p of [prompt(true), prompt(false)]) {
      expect(p).toContain("help them work out what it is");
      expect(p).toContain("Never add a what-if about symptoms they didn't mention");
      expect(p).toContain("Say it once.");
      expect(p).not.toContain("Repeat a warning");
      for (const sign of [
        "can't breathe",
        "throat swelling",
        "crushing chest pressure",
        "face drooping",
        "slurred speech",
        "worst-ever headache",
        "overdose or poison",
        "wanting to die",
        "carbon monoxide alarm",
        "sparking wire",
        "Stroke signs that passed still need the ER that day",
      ])
        expect(p).toContain(sign);
      expect(p).toContain("lead with the one call to make");
      expect(p).toContain("get explicit permission for that recipient");
    }
    expect(description("list_contacts")).toContain("message_contact");
    expect(description("list_contacts")).not.toContain("send_message");
    expect(description("message_contact")).toContain("relay does not authorize forwarding");
    expect(description("facetime_call")).toContain("cannot summon emergency services");
  });
});
