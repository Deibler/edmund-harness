/** The website on a phone: under the browser's own bars, and over its keyboard. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { followKeyboard, ride } from "../dashboard/user-web/src/lib/keyboard.ts";
import { holdPageSize } from "../dashboard/user-web/src/lib/page-size.ts";
import { rideScrolled } from "../dashboard/user-web/src/lib/riders.ts";

const SOURCE = join(import.meta.dir, "..", "dashboard", "user-web", "src");
const STYLES = join(SOURCE, "styles");

/** What comes over the page for a while, and has a colour of its own to the edge. */
const MAY_BE_FIXED = new Set([":is(.greeting, .spotlight)"]);

test("nothing of the page is fixed to the window", () => {
  // Safari on an iPhone fills the space under its toolbar with the colour of
  // whatever is fixed at the edge. The cloth was, and its shadow made a brown band.
  const fixed: string[] = [];
  for (const name of readdirSync(STYLES)) {
    const css = readFileSync(join(STYLES, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      if (/position:\s*fixed/.test(body!)) fixed.push(selector!.trim());
    }
  }
  expect(fixed.filter((s) => !MAY_BE_FIXED.has(s))).toEqual([]);
  expect(fixed.length).toBeGreaterThan(0);
});

describe("the size of the page", () => {
  const SIZE = "width=device-width, initial-scale=1";
  const sizeOn = (iphone: boolean) => {
    const before = ["CSS", "document"].map(
      (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
    );
    const page = { content: SIZE };
    const put = (k: string, value: unknown) =>
      Object.defineProperty(globalThis, k, { value, configurable: true });
    put("CSS", { supports: (name: string) => iphone && name === "-webkit-touch-callout" });
    put("document", { querySelector: () => page });
    try {
      holdPageSize();
    } finally {
      for (const [k, was] of before) {
        if (was) Object.defineProperty(globalThis, k, was);
        else Reflect.deleteProperty(globalThis, k);
      }
    }
    return page.content;
  };

  test("an iPhone is told to keep it when a field is pressed", () => {
    // Read at 85%, a field of 16 points is 13.6 there, and the page jumped (2026-12-23).
    expect(sizeOn(true)).toBe(`${SIZE}, minimum-scale=1, maximum-scale=1`);
  });

  test("anything else is not, or two fingers could not zoom in", () => {
    expect(sizeOn(false)).toBe(SIZE);
  });

  test("both pages hold it before they draw anything", () => {
    for (const main of ["main.tsx", "chat/main.tsx"]) {
      const source = readFileSync(join(SOURCE, main), "utf8");
      expect(source.indexOf("\nholdPageSize();")).toBeGreaterThan(0);
      expect(source.indexOf("\nholdPageSize();")).toBeLessThan(source.search(/\.render\(/));
    }
  });
});

test("a thread that is looked at cannot be pulled to one side", () => {
  // The glass under the field is drawn past the window, and a finger could drag the whole job
  // off by that much (2026-12-29). A long path in a post did the same to what was said.
  const css = readFileSync(join(STYLES, "read-only.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)];
  const of = (selector: string) => rules.find(([, s]) => s!.trim() === selector)?.[2];
  // Not hidden: what is hidden can still be scrolled.
  expect(of(".page[data-read-only]")).toContain("overflow-x: clip;");
  expect(of(".read-only")).toContain("overflow-wrap: anywhere;");
  expect(of(".read-only .code-block pre")).toContain("white-space: pre-wrap;");
});

test("no button is asked to limit its own lines: Safari does not", () => {
  const limited = new Set<string>();
  for (const name of readdirSync(STYLES)) {
    const css = readFileSync(join(STYLES, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      if (!body!.includes("-webkit-line-clamp")) continue;
      for (const one of selector!.split(/,(?![^()]*\))/)) {
        const last = one
          .trim()
          .split(/[\s>]+/)
          .at(-1)!;
        for (const [, className] of last.matchAll(/\.([\w-]+)/g)) limited.add(className!);
      }
    }
  }
  expect(limited).toContain("glance-words");
  const wrong: string[] = [];
  for (const file of new Glob("**/*.tsx").scanSync(SOURCE)) {
    const source = readFileSync(join(SOURCE, file), "utf8");
    for (const [, button] of source.matchAll(/<button\b((?:[^>]|=>)*)>/g)) {
      const names = button!.match(/className=(?:"[^"]*"|\{[^}]*\})/)?.[0].match(/[\w-]+/g) ?? [];
      for (const n of names)
        if (limited.has(n) || /^line-clamp-/.test(n)) wrong.push(`${file}: ${n}`);
    }
  }
  expect(wrong).toEqual([]);
});

describe("the keyboard", () => {
  const TALL = 677;
  // New for each test: what follows the keyboard listens for as long as the page is there.
  const WIDE = 393;
  const newView = () =>
    Object.assign(new EventTarget(), { width: WIDE, height: TALL, offsetTop: 0, scale: 1 });
  let view = newView();
  const set = new Map<string, string>();
  const kept = new Map<string, string>();
  let wentTo: number[] = [];
  let writing: unknown = null;
  let active = true;

  /** A place on the page, that writes down what is done to it. */
  const place = (holds: unknown) => {
    const did: string[] = [];
    const style: Record<string, string> = {};
    let y = 0;
    const el = {
      did,
      style,
      contains: (x: unknown) => x === holds,
      checkVisibility: () => true,
      get y() {
        return y;
      },
      animate: ([from, to]: Array<{ transform: string }>) => {
        const px = ({ transform }: { transform: string }) =>
          -Number(transform.split(", ")[1]!.slice(0, -2));
        did.push(`${px(from!)} to ${px(to!)}`);
        y = px(to!);
        let done = () => {};
        let stop = (_: Error) => {};
        const finished = new Promise<void>((yes, no) => {
          done = yes;
          stop = no;
        });
        arrive = async () => {
          done();
          await finished.catch(() => {});
          await Promise.resolve();
        };
        return {
          finished,
          cancel: () => {
            y = 0;
            stop(new Error("cancelled"));
          },
        };
      },
    };
    return el;
  };
  let arrive = async () => {};

  const field = Object.assign(new EventTarget(), {
    matches: () => true,
    closest: () => null,
    value: "half a line",
    focus: (how: unknown) => {
      focused = how;
      writing = field;
    },
    setSelectionRange: () => {},
  });
  let focused: unknown = null;
  const newPage = () => {
    const target = new EventTarget();
    return Object.defineProperties(target, {
      documentElement: {
        value: {
          style: { setProperty: (k: string, v: string) => set.set(k, v) },
          dataset: {},
          clientWidth: WIDE,
        },
      },
      activeElement: { get: () => writing },
    });
  };
  let page = newPage();
  const globals = (): Record<string, unknown> => ({
    // The look back at how tall it really is, made when a test says so.
    setTimeout: (look: () => void) => {
      settle = look;
    },
    clearTimeout: () => {},
    window: { visualViewport: view },
    innerHeight: TALL,
    innerWidth: 393,
    scrollY: 0,
    document: page,
    scrollTo: (_: number, y: number) => wentTo.push(y),
    matchMedia: (q: string) => ({ matches: q.includes("coarse") }),
    localStorage: {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => kept.set(k, v),
    },
    navigator: {
      get userActivation() {
        return { isActive: active };
      },
    },
    getComputedStyle: (el: { y: number }) => ({
      transform: el,
      paddingTop: "0",
      paddingBottom: "0",
    }),
    DOMMatrix: class {
      m42: number;
      constructor(el: { y: number }) {
        this.m42 = -el.y;
      }
    },
  });
  const before = Object.keys(globals()).map(
    (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
  );
  let el = place(field);
  let settle = () => {};
  let leave = () => {};
  let leaving: Array<() => void> = [];
  beforeEach(() => {
    view = newView();
    page = newPage();
    for (const [k, value] of Object.entries(globals())) {
      Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }
    wentTo = [];
    writing = null;
    focused = null;
    active = true;
    kept.clear();
    el = place(field);
    leave = ride({
      el: el as unknown as HTMLElement,
      moves: (by) => by,
      lay: (height) => el.did.push(`laid at ${height}`),
    });
    el.did.length = 0;
    followKeyboard();
  });
  afterEach(() => {
    // Down again: how tall it is, is kept for the whole page.
    writing = field;
    say({});
    leaveIt();
    for (const stop of [leave, ...leaving]) stop();
    leaving = [];
    for (const [k, was] of before) {
      if (was) Object.defineProperty(globalThis, k, was);
      else Reflect.deleteProperty(globalThis, k);
    }
  });
  const say = (next: Partial<typeof view>) => {
    Object.assign(view, { width: WIDE, height: TALL, offsetTop: 0, scale: 1 }, next);
    view.dispatchEvent(new Event("resize"));
    return [set.get("--covered"), set.get("--slid")];
  };
  const at = (name: string, target: unknown) => {
    const event = new Event(name);
    Object.defineProperty(event, "target", { value: target });
    page.dispatchEvent(event);
  };
  const press = () => {
    writing = field;
    at("focusin", field);
  };
  const leaveIt = () => {
    writing = null;
    at("focusout", field);
  };

  test("says how much it covers, and where the phone slid the page", () => {
    expect(say({ height: 350, offsetTop: 45 })).toEqual(["327px", "45px"]);
    expect(say({})).toEqual(["0px", "0px"]);
  });

  test("a page left slid up after it is put back", () => {
    expect(say({ offsetTop: 45 })).toEqual(["0px", "0px"]);
    expect(wentTo).toContain(0);
  });

  test("zooming in with two fingers is not one", () => {
    press();
    expect(say({ width: WIDE / 2, height: 300, offsetTop: 120, scale: 2 })).toEqual(["0px", "0px"]);
    expect(wentTo).toEqual([]);
    expect(el.did).toEqual([]);
  });

  test("a reader's own page size is not a zoom, whatever the phone calls it", () => {
    press();
    expect(say({ height: 350, scale: 1.15 })).toEqual(["327px", "0px"]);
    expect(el.did).toEqual(["0 to 327"]);
  });

  test("the field goes up as far as it covers, and is laid out there once it has arrived", async () => {
    press();
    say({ height: 350 });
    expect(el.did).toEqual(["0 to 327"]);
    await arrive();
    expect(el.did).toEqual(["0 to 327", "laid at 327"]);
  });

  test("on the way down it is laid out for all the room first, and held where it was", async () => {
    press();
    say({ height: 350 });
    await arrive();
    el.did.length = 0;
    leaveIt();
    expect(el.did).toEqual(["laid at 0", "327 to 0"]);
  });

  test("the next time it sets off at once, before the phone has said anything", async () => {
    press();
    say({ height: 350 });
    await arrive();
    leaveIt();
    await arrive();
    say({});
    el.did.length = 0;
    press();
    expect(el.did).toEqual(["0 to 327"]);
    // What the phone still says of the page without one is not believed yet.
    say({});
    expect(el.did).toEqual(["0 to 327"]);
  });

  test("one that never came is not counted on again", () => {
    kept.set("keyboard-height/393", "327");
    press();
    expect(el.did).toEqual(["0 to 327"]);
    settle();
    expect(el.did).toEqual(["0 to 327", "327 to 0"]);
    expect(kept.get("keyboard-height/393")).toBe("0");
  });

  test("a keyboard nobody pressed for is waited for", () => {
    kept.set("keyboard-height/393", "327");
    active = false;
    press();
    expect(el.did).toEqual([]);
  });

  test("one for a field of another sheet moves nothing here", () => {
    press();
    writing = Object.assign({}, field, { matches: () => true });
    say({ height: 350 });
    expect(el.did).toEqual([]);
  });

  test("messages go up only as far as they would be covered", async () => {
    // What is said, how tall the view is, and how far down it stands.
    const goesUp = (long: number, tall: number, at: number) => {
      const list = place(null);
      const row = (top: number, bottom: number) => ({
        offsetHeight: bottom - top,
        getBoundingClientRect: () => ({ top, bottom }),
      });
      const body = { children: [row(0, 40), row(40, long), row(0, 0)], y: 0 };
      const stop = rideScrolled(
        list as unknown as HTMLElement,
        { clientHeight: tall, scrollTop: at } as HTMLElement,
        body as unknown as HTMLElement,
      );
      leaving.push(stop);
      return list;
    };
    const full = goesUp(5_000, 600, 4_400);
    const short = goesUp(400, 600, 0);
    const fits = goesUp(200, 600, 0);
    press();
    say({ height: 350 });
    expect(full.did).toEqual(["0 to 327"]);
    expect(short.did).toEqual(["0 to 127"]);
    expect(fits.did).toEqual(["0 to 0"]);
  });

  test("a field that is pressed is focused by the page, so the phone does not slide it", () => {
    const touch = (name: string, y: number) => {
      const event = new Event(name, { cancelable: true });
      Object.defineProperty(event, "target", { value: field });
      Object.assign(event, {
        touches: [{ clientX: 100, clientY: 600 }],
        changedTouches: [{ clientX: 100, clientY: y }],
      });
      page.dispatchEvent(event);
      return event.defaultPrevented;
    };
    touch("touchstart", 600);
    expect(touch("touchend", 540)).toBe(false);
    expect(focused).toBeNull();
    touch("touchstart", 600);
    expect(touch("touchend", 603)).toBe(true);
    expect(focused).toEqual({ preventScroll: true });
  });
});
