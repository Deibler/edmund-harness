import { describe, expect, test } from "bun:test";
import { invitation } from "../dashboard/user-web/src/chat/signin/invitation.ts";
import { standAt } from "../dashboard/user-web/src/chat/thread/follow.ts";
import { plainWords } from "../dashboard/user-web/src/lib/format.ts";
/** Reading a conversation while it goes on: where the page stands, and a reply half written. */
import { isBoard } from "../dashboard/user-web/src/lib/gl/liquid.ts";
import { closeMarks, withoutEmptyBullet } from "../dashboard/user-web/src/lib/writing.ts";

describe("where the page stands", () => {
  const height = 600;
  test("at the end, while the question can still be seen", () => {
    expect(standAt({ at: 0, end: 100, height }, { top: 550, height: 50 })).toBe(100);
  });
  test("never past the question, however long the answer grows", () => {
    expect(standAt({ at: 400, end: 9_000, height }, { top: 550, height: 50 })).toBe(530);
  });
  test("a long question leaves most of the view to the answer", () => {
    const at = standAt({ at: 0, end: 9_000, height }, { top: 500, height: 2_000 });
    // Its last lines are at the top, over the first of the answer.
    expect(at).toBe(500 + 2_000 - 240);
  });
  test("never back up", () => {
    expect(standAt({ at: 800, end: 9_000, height }, { top: 550, height: 50 })).toBe(800);
  });
  test("at the very end for whoever asked to go there", () => {
    expect(standAt({ at: 0, end: 9_000, height }, null)).toBe(9_000);
  });
});

describe("the page a sign-in link opens", () => {
  test("has nothing to open until it can say whose conversation it is", () => {
    expect(invitation(null, false)).toMatchObject({ press: null, line: "Checking your link." });
    expect(invitation(null, true)).toMatchObject({ press: "ask", label: "Try again" });
    const known = invitation("the number ending in 0001", false);
    expect(known.press).toBe("open");
    expect(known.line).toContain("the number ending in 0001");
  });
});

test("a line of only words has no marks and no pictures", () => {
  expect(plainWords("\u26a0\ufe0f **Disk** is low")).toBe("Disk is low");
  expect(plainWords("Done \u{1f44d}\u{1f3fd}")).toBe("Done");
  expect(plainWords("Caf\u00e9, $5, 3 of 4 \u00a9")).toBe("Caf\u00e9, $5, 3 of 4 \u00a9");
});

test("a reply that was stopped does not end in an empty bullet", () => {
  expect(withoutEmptyBullet("Buy:\n- nails\n- ")).toBe("Buy:\n- nails");
  // These say something.
  for (const whole of ["Buy:\n- nails", "The answer:\n42.", "3 - 2", "-"]) {
    expect(withoutEmptyBullet(whole)).toBe(whole);
  }
});

describe("a reply half written", () => {
  const cases: Array<[string, string, string]> = [
    ["bold from its first word", "It is **very lo", "It is **very lo**"],
    ["bold about to close", "It is **very long*", "It is **very long**"],
    ["slanted", "It is *very", "It is *very*"],
    ["a mark with nothing after it yet", "It is **", "It is "],
    ["code", "Run `bun te", "Run `bun te`"],
    ["a link as its words", "See [the store](https://exa", "See the store"],
    ["a link's words still coming", "See [the st", "See the st"],
    [
      "a whole link",
      "See [the store](https://example.com).",
      "See [the store](https://example.com).",
    ],
    ["a list made with stars", "* one\n* two\n* three", "* one\n* two\n* three"],
    ["a bullet with nothing after it yet", "Buy:\n- nails\n- ", "Buy:\n- nails"],
    ["a table before its columns are known", "Here:\n\n| a | b |\n|--", "Here:\n"],
    ["marks inside a block of code", "```\na ** b", "```\na ** b"],
    ["finished paragraphs above", "2 * 3\n\nnow **b", "2 * 3\n\nnow **b**"],
  ];
  for (const [name, text, shown] of cases) {
    test(name, () => expect(closeMarks(text)).toBe(shown));
  }
});

test("a button and a field with its button are filled; a board is filled where it says", () => {
  // As React writes `data-drop` with no value.
  const plain = "true";
  expect([[plain], [plain, plain]].map(isBoard)).toEqual([false, false]);
  expect([["clear"], ["metal", ""], ["", "", ""]].map(isBoard)).toEqual([true, true, true]);
});
