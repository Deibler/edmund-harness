/**
 * "A browser just signed in" is how a person learns that somebody else has
 * their conversation, so it is owed until it has been sent. It used to be one
 * call to the daemon, and a sign-in while the daemon was restarting was never
 * told to anybody.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eraseWebsite } from "../src/webchat/erase.ts";
import { signInNotice } from "../src/webchat/note.ts";
import { SignInNotices, signInNoticesFor } from "../src/webchat/sign-in-notices.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const ROBIN = keyOf(PEOPLE.operator.handle);
const SAM = keyOf(PEOPLE.friend.handle);
const MINUTE = 60_000;

let site: ChatSite;
let now: number;
let texted: string[];
let messagesUp: boolean;

beforeEach(() => {
  now = Date.now();
  texted = [];
  messagesUp = true;
  site = new ChatSite({ now: () => now });
});
afterEach(() => site.close());

const daemon = (send?: (key: string, text: string) => Promise<boolean>) =>
  new SignInNotices({
    access: site.world.deps.access,
    now: () => now,
    send:
      send ??
      (async (key, text) => {
        if (messagesUp) texted.push(`${key}: ${text}`);
        return messagesUp;
      }),
  });
const signIn = (key = ROBIN) =>
  site.ask("/api/open", { json: { ticket: site.world.deps.access.invite(key).ticket } });
const owed = () => site.world.deps.access.owedNotices().length;

describe("a sign-in", () => {
  test("is let in without waiting for the daemon, and is owed a text", async () => {
    site.daemon.door.signedIn = () => new Promise<void>(() => {});
    const started = performance.now();
    expect((await signIn()).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(owed()).toBe(1);
  });

  test("is told once, however often it is asked for at the same time", async () => {
    await signIn();
    const notices = daemon();
    await Promise.all([notices.sendOwed(), notices.sendOwed(), notices.sendOwed()]);
    await notices.sendOwed();
    expect(texted).toEqual([`${ROBIN}: ${signInNotice("A browser")}`]);
    expect(owed()).toBe(0);
  });

  test("while Messages is down is told when it is back, with how long ago it was", async () => {
    await signIn();
    messagesUp = false;
    await daemon().sendOwed();
    expect(owed()).toBe(1);
    now += 20 * MINUTE;
    messagesUp = true;
    // Another daemon, as after a restart.
    await daemon().sendOwed();
    expect(texted).toHaveLength(1);
    expect(texted[0]).toContain("signed in to our chat on the website about 20 minutes ago");
  });

  test("is still told when that browser has signed out again", async () => {
    const cookie = (await signIn()).headers.get("set-cookie")!.split(";")[0]!;
    await site.ask("/api/sign-out", { cookie, json: { all: true } });
    await daemon().sendOwed();
    expect(texted).toHaveLength(1);
  });

  test("that comes in while others are being sent is sent too", async () => {
    await signIn();
    let began = 0;
    const notices: SignInNotices = daemon(async (key) => {
      if (++began === 1) {
        await signIn(SAM);
        void notices.sendOwed();
      }
      texted.push(key);
      return true;
    });
    await notices.sendOwed();
    expect(texted).toEqual([ROBIN, SAM]);
  });

  test("that cannot be told does not hold up the next person's, and ends after a day", async () => {
    await signIn(SAM);
    now += 1;
    await signIn(ROBIN);
    const throwing = async (key: string) => {
      if (key === SAM) throw new Error("no such chat");
      texted.push(key);
      return true;
    };
    await daemon(throwing).sendOwed();
    expect(texted).toEqual([ROBIN]);
    expect(owed()).toBe(1);
    now += 25 * 60 * MINUTE;
    await daemon(throwing).sendOwed();
    expect(owed()).toBe(0);
  });

  test("of somebody who is erased is told to nobody", async () => {
    await signIn(SAM);
    await signIn(ROBIN);
    eraseWebsite(site.world.dataDir, SAM);
    await daemon().sendOwed();
    expect(texted.map((t) => t.split(": ")[0])).toEqual([ROBIN]);
  });

  test("is told to nobody where the config says so", async () => {
    const { config } = site.world.deps;
    config.webchat.announce_sign_in = false;
    await signIn();
    expect(owed()).toBe(0);
    expect(signInNoticesFor(config, async () => true)).toBeNull();
  });
});
