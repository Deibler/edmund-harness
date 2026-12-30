import { afterAll, beforeAll, describe, expect, test } from "bun:test";
/** The website's own back and forward, and the file a copied table becomes. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { csvOf } from "../dashboard/user-web/src/lib/copy.ts";

const steps: Array<{ state: { at: number } | null; hash: string }> = [{ state: null, hash: "" }];
let now = 0;
const heard: Array<() => void> = [];
const kept = new Map<string, string>();
const move = (by: number) => {
  now = Math.max(0, Math.min(steps.length - 1, now + by));
  for (const f of heard) f();
};
const globals: Record<string, unknown> = {
  document: { documentElement: { dataset: {} } },
  location: {
    get hash() {
      return steps[now]!.hash;
    },
  },
  history: {
    get state() {
      return steps[now]!.state;
    },
    pushState: (state: { at: number }, _: string, url: string) => {
      steps.splice(++now, steps.length, { state, hash: url.slice(1) });
    },
    back: () => move(-1),
    forward: () => move(1),
  },
  sessionStorage: {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => kept.set(k, v),
  },
  addEventListener: (name: string, f: () => void) => name === "popstate" && heard.push(f),
};
const before = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
type PlaceModule = typeof import("../dashboard/user-web/src/chat/state/place.ts");
let site: PlaceModule;
beforeAll(async () => {
  for (const [k, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  site = await import("../dashboard/user-web/src/chat/state/place.ts");
});
afterAll(() => {
  for (const [k, was] of before as Array<[string, PropertyDescriptor | undefined]>) {
    if (was) Object.defineProperty(globalThis, k, was);
    else delete (globalThis as Record<string, unknown>)[k];
  }
});

test("back and forward know whether there is anywhere to go", () => {
  const at = () => {
    const { page, id, at, top } = site.place.get();
    return [page, id, at > 0, at < top];
  };
  expect(at()).toEqual(["home", null, false, false]);
  site.go("topics");
  site.go("topic", "abc");
  site.go("topic", "abc"); // Where they are already: not a step.
  expect(at()).toEqual(["topic", "abc", true, false]);
  site.back();
  expect(at()).toEqual(["topics", null, true, true]);
  site.back();
  expect(at()).toEqual(["home", null, false, true]);
  site.forward();
  site.go("files");
  // A new way from here: the old one ahead is gone.
  expect(at()).toEqual(["files", null, true, false]);
});

describe("a table saved for Excel", () => {
  test("quotes what needs it", () => {
    expect(
      csvOf([
        ["a,b", 'say "hi"'],
        ["two\nlines", "plain"],
      ]),
    ).toBe('\uFEFF"a,b","say ""hi"""\r\n"two\nlines","plain"\r\n');
  });
  test("never runs as a formula, and leaves negative numbers alone", () => {
    const kept = (cell: string) => csvOf([[cell]]).slice(2, -3);
    const formulas = ["=1+1", "@SUM(A1)", "+cmd", "-cmd", " =1+1", "\t=1+1", "\uff1d1+1", "-1\n+2"];
    formulas.push("-1+cmd|' /C calc'!A0", "-2+3", "-1+HYPERLINK(1)", "+1-1", "-5 apples");
    for (const cell of formulas) expect(kept(cell)).toBe(`'${cell}`);
    for (const cell of [
      "-4.20",
      "-$1,234.50",
      "-25%",
      "+15%",
      "-.5",
      "-1.234,50",
      "$5",
      "-",
      "a-b",
    ])
      expect(kept(cell)).toBe(cell);
    // Where a semicolon parts the cells, this would otherwise be two.
    expect(csvOf([["a;=1+1"]])).toBe('\uFEFF"a;=1+1"\r\n');
  });
});

test("hiding the page waits for no transition", () => {
  // The rail and the page fade in on the first visit. That fade held every one of
  // them on the screen, under the notes, for 0.9 s after Hide was pressed (2026-12-23).
  const css = readFileSync(join(import.meta.dir, "../dashboard/user-web/src/index.css"), "utf8");
  expect(css).toMatch(/html\.covered #root \* \{\s*transition: none !important;/);
  expect(css.indexOf("html.covered #root *")).toBeLessThan(css.indexOf("@layer"));
});
