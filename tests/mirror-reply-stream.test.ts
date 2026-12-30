import { describe, expect, test } from "bun:test";
import { followupVerdict } from "../integrations/mirror/src/followup.ts";
import { ReplyStream, spokenForm } from "../integrations/mirror/src/reply-stream.ts";
import { conversationIntent, opensWithName } from "../integrations/mirror/src/utterance.ts";
import { householdHint } from "../integrations/mirror/src/vocabulary.ts";
import type { Config } from "../src/config/config.ts";

const FIRST = "The forecast is clear through Sunday. ";
const SECOND = "Highs reach the upper seventies and the nights stay mild all week. ";

describe("ReplyStream", () => {
  test("releases a sentence only once the writing has gone on past it", () => {
    const stream = new ReplyStream(12);
    expect(stream.push(FIRST)).toEqual([]);
    expect(stream.push("Highs ")).toEqual([]);
    expect(stream.push(SECOND.slice(6))).toEqual([FIRST.trim()]);
  });

  test("never releases a control word, however it arrives", () => {
    for (const reply of [["KEEP_", "QUIET"], ["[SIL", "ENT]"], ["KEEP DRAFT - nothing new"]]) {
      const stream = new ReplyStream();
      expect(reply.flatMap((part) => stream.push(part))).toEqual([]);
      expect(stream.remainder(reply.join(""))).toBe("");
    }
  });

  test("stops the whole stream when a control word follows narration", () => {
    const stream = new ReplyStream();
    expect(stream.push(`It is done.\nKEEP_QUIET\n\n${SECOND}${SECOND}`)).toEqual([]);
  });

  test("holds narration that says nothing needs saying", () => {
    const stream = new ReplyStream();
    expect(stream.push(`No reply needed here. ${SECOND}${SECOND}`)).toEqual([]);
  });

  test("holds a lead-in to a tool call and drops it when the call begins", () => {
    const stream = new ReplyStream(12);
    expect(stream.push("Sure. Let me check your calendar for that day. And the week. ")).toEqual(
      [],
    );
    stream.toolStarted();
    expect(stream.push(`\n\n${FIRST}${SECOND}`)).toEqual([FIRST.trim()]);
    expect(stream.remainder(`${FIRST}${SECOND}`)).toBe(SECOND.trim());
  });

  test("releases an announcement once it is clearly part of a long answer", () => {
    const stream = new ReplyStream(12);
    const out = stream.push(`Let me explain how it works. ${SECOND.repeat(5)}`);
    expect(out[0]).toBe("Let me explain how it works.");
  });

  test("never repeats what was released when the reply was rewritten", () => {
    const stream = new ReplyStream(12);
    expect(stream.push(`${FIRST}${SECOND}`)).toEqual([FIRST.trim()]);
    expect(stream.remainder(`Good morning. ${FIRST}Bring a coat.`)).toBe(
      "Good morning. Bring a coat.",
    );
  });

  test("a reply that ends by asking for quiet says none of itself", () => {
    const reply = `${FIRST}${SECOND}Nobody asked me.\nKEEP_QUIET`;
    const stream = new ReplyStream();
    expect((reply.match(/.{1,5}/gs) ?? []).flatMap((part) => stream.push(part))).toEqual([]);
    // With a short hold the first sentence would have been said.
    const early = new ReplyStream(12);
    expect((reply.match(/.{1,5}/gs) ?? []).flatMap((part) => early.push(part))).not.toEqual([]);
  });

  test("a long answer still starts before it is finished", () => {
    const stream = new ReplyStream();
    expect(stream.push(FIRST)).toEqual([]);
    expect(stream.push(SECOND.repeat(7))[0]).toBe(FIRST.trim());
  });

  test("holds everything from an unfinished code block on", () => {
    const stream = new ReplyStream();
    expect(stream.push(`\`\`\`\n${FIRST}${SECOND}`)).toEqual([]);
    expect(stream.push(`\n\`\`\`\n${SECOND}`)).not.toContain(FIRST.trim());
  });

  test("says no markup, links or tool names", () => {
    expect(spokenForm("**Lunch** is at [the cafe](https://example.test/x) today.")).toBe(
      "Lunch is at the cafe today.",
    );
    expect(spokenForm("It is all at https://example.test/a?b=1.")).toBe("It is all at.");
    expect(spokenForm("I called render_mirror_content. It is on the glass.")).toBe(
      "It is on the glass.",
    );
    expect(spokenForm("```\ncode\n```")).toBe("");
  });
});

describe("follow-up judgement", () => {
  const verdict = (text: string, askedQuestion = false) =>
    followupVerdict(text, { askedQuestion, household: ["Zorblat", "Quimby"] });

  test("takes anything that could be a request", () => {
    for (const text of [
      "and tomorrow",
      "what about Tuesday",
      "stop",
      "yes",
      "no",
      "the blue one",
      "Zorblat's birthday is when",
      "I told you to add milk",
      "what did he say",
    ]) {
      expect(verdict(text)).toBe("take");
    }
  });

  test("leaves noise, scraps and talk between other people", () => {
    expect(verdict("um, uh")).toBe("noise");
    expect(verdict("[inaudible]")).toBe("noise");
    expect(verdict("you")).toBe("noise");
    expect(verdict("and then the")).toBe("fragment");
    expect(verdict("Quimby, can you grab the door")).toBe("someone_else");
    expect(verdict("so anyway I told her no")).toBe("overheard");
    expect(verdict("and he was like, no way")).toBe("overheard");
  });

  test("after a question of its own, only noise is left", () => {
    expect(verdict("and then the", true)).toBe("take");
    expect(verdict("hmm", true)).toBe("noise");
  });
});

describe("goodbyes and names", () => {
  test("hears a goodbye in ordinary words", () => {
    for (const text of [
      "Okay, thanks a lot.",
      "No, that's all I need, thank you.",
      "Great, thanks Edmund!",
      "Alright, I'm all set.",
      "Good night, see you tomorrow",
      "Nope, we're good",
      "Nothing else for now",
    ]) {
      expect(conversationIntent(text)).toBe("bye");
    }
  });

  test("does not mistake a request for a goodbye", () => {
    for (const text of [
      "thanks, and what about tomorrow",
      "turn the lights off, good night",
      "okay great",
      "no",
      "did they say thank you",
      "are we all set for Friday",
    ]) {
      expect(conversationIntent(text)).toBe("message");
    }
  });

  test("an unsure recording has to open with the name", () => {
    expect(opensWithName("Edmund, what time is it")).toBe(true);
    expect(opensWithName(" Hey Edmond.")).toBe(true);
    expect(opensWithName("I asked Edmund yesterday")).toBe(false);
    expect(opensWithName("Edmund's on the other screen")).toBe(false);
    expect(opensWithName("admit it")).toBe(false);
  });
});

describe("household hint", () => {
  test("is built from configuration at run time", () => {
    const hint = householdHint({
      owner: { name: "Zorblat Vane" },
      contacts: [{ name: "Quimby Ash", handles: ["x"] }, { handles: ["y"] }],
      mirror: { vocabulary: ["Bramblewick"] },
    } as unknown as Config);
    expect(hint).toContain("Bramblewick, Zorblat, Quimby.");
    expect(hint).not.toContain("Vane");
  });
});
