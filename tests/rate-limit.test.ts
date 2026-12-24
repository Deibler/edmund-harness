/** The public pages' limiter: exact inside its window, and not to be reset by asking from more addresses. */
import { beforeEach, describe, expect, test } from "bun:test";
import { RateLimiter } from "../src/web/rate-limit.ts";

let now = 0;
beforeEach(() => {
  now = 1_000_000;
});
const limiter = (max: number, maxKeys?: number) =>
  new RateLimiter({ max, windowMs: 1_000, maxKeys, now: () => now });

describe("a limiter", () => {
  test("lets a key through until its limit, and again once the window has passed", () => {
    const l = limiter(2);
    expect([l.allow("a"), l.allow("a"), l.allow("a"), l.allow("b")]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    now += 1_001;
    expect(l.allow("a")).toBe(true);
  });

  test("keeps a key's count however many others come after it", () => {
    const l = limiter(1, 3);
    expect(l.allow("guesser")).toBe(true);
    for (let i = 0; i < 50; i++) l.allow(`other-${i}`);
    expect(l.allow("guesser")).toBe(false);
  });

  test("gives newcomers one allowance between them while there is no room", () => {
    const l = limiter(2, 3);
    for (const key of ["a", "b", "c"]) l.allow(key);
    expect([l.allow("d"), l.allow("e"), l.allow("f")]).toEqual([true, true, false]);
    expect(l.allow("a")).toBe(true);
  });

  test("makes room by forgetting who has been quiet for a whole window", () => {
    const l = limiter(1, 2);
    l.allow("a");
    now += 600;
    l.allow("b");
    now += 600;
    expect([l.allow("c"), l.allow("d"), l.allow("e")]).toEqual([true, true, false]);
    expect(l.allow("b")).toBe(false);
  });

  test("can be asked whether a key is at its limit without counting the question", () => {
    const l = limiter(2, 2);
    for (let i = 0; i < 9; i++) expect(l.isFull("a")).toBe(false);
    l.allow("a");
    expect(l.isFull("a")).toBe(false);
    l.allow("a");
    expect(l.isFull("a")).toBe(true);
    now += 1_001;
    expect(l.isFull("a")).toBe(false);
  });
});
