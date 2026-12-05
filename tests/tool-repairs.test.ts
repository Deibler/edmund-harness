/**
 * Slips the model keeps making in spite of the tool's own description, and
 * how a call is mended instead of refused. Telling it did not work: in the 11
 * days to 2026-12-05, 19 `remember_about_person` calls named a `preferences`
 * section the description says does not exist, and 13 `remember_about_subject`
 * calls put a sentence where the description says one word; 4 of those
 * lessons were never saved. A mended call says what was changed.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { callTool } from "../src/mcp/server.ts";
import { repairSubjectLesson } from "../src/mcp/tools/memory.ts";
import { repairPersonNote } from "../src/mcp/tools/person.ts";
import type { ToolDef } from "../src/mcp/tools/types.ts";

describe("remember_about_person", () => {
  test("a section alias is saved under the section it means, and says so", () => {
    const out = repairPersonNote({ section: "preferences", note: "Takes oat milk." });
    expect(out.args).toEqual({ section: "what-ive-learned", note: "Takes oat milk." });
    expect(out.notes[0]).toContain("what-ive-learned");
    expect(repairPersonNote({ section: "recurring-topics", note: "x" }).args.section).toBe(
      "what-ive-learned",
    );
  });

  test("a real section, or a name with no obvious meaning, is left for the schema", () => {
    expect(repairPersonNote({ section: "open-items", note: "x" }).notes).toEqual([]);
    expect(repairPersonNote({ section: "favorites", note: "x" }).args.section).toBe("favorites");
    expect(repairPersonNote({ section: "constructor", note: "x" }).args.section).toBe(
      "constructor",
    );
  });
});

describe("remember_about_subject", () => {
  const lesson = {
    domain: "endurance training",
    title: "Easy runs stay easy only with a heart-rate cap",
    applies: "Runners new to structured plans",
    learned: "Told a runner to run by feel; every easy day drifted to tempo.",
  };

  test("a sentence in outcome moves to learned, and the outcome is untested", () => {
    const out = repairSubjectLesson({ ...lesson, outcome: "I sent the plan and she ignored it" });
    expect(out.args.outcome).toBe("untested");
    expect(out.args.learned).toBe(`${lesson.learned} Outcome: I sent the plan and she ignored it`);
    expect(out.notes[0]).toContain("untested");
  });

  test("a sentence that starts with an outcome keeps that outcome", () => {
    const out = repairSubjectLesson({ ...lesson, outcome: "Worked for her after two weeks" });
    expect(out.args.outcome).toBe("worked");
  });

  test("the word in another case is just that word; a single unknown word is refused", () => {
    expect(repairSubjectLesson({ ...lesson, outcome: "Rejected" })).toEqual({
      args: { ...lesson, outcome: "rejected" },
      notes: [],
    });
    expect(repairSubjectLesson({ ...lesson, outcome: "Probably" }).args.outcome).toBe("Probably");
  });
});

describe("callTool", () => {
  test("runs a tool's repair before checking, and the result says what it changed", async () => {
    let seen: unknown = null;
    const tool: ToolDef = {
      name: "pick",
      description: "",
      inputSchema: z.object({ colour: z.enum(["red", "blue"]) }).strict(),
      repair: (args) =>
        args.colour === "crimson"
          ? { args: { ...args, colour: "red" }, notes: ["crimson was taken as red."] }
          : { args, notes: [] },
      handler: (args) => {
        seen = args;
        return { content: [{ type: "text", text: "picked" }] };
      },
    };
    const result = await callTool(new Map([["pick", tool]]), "pick", { colour: "crimson" });
    expect(seen).toEqual({ colour: "red" });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "picked" },
      { type: "text", text: "Note: crimson was taken as red." },
    ]);
  });
});
