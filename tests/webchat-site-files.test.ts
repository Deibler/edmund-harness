/** Files on the website: whose they are, and that nothing in one can act on the page. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Previews } from "../dashboard/server/chat/previews.ts";
import { parseRange } from "../dashboard/server/chat/serve-file.ts";
import type { ChatPage, LibraryItem, Uploaded } from "../dashboard/server/chat/types.ts";
import { receivedCopies } from "../src/persona/media-paths.ts";
import { sandboxDir } from "../src/persona/sandbox.ts";
import { runCommand } from "../src/util/run-command.ts";
import { keepFile, slotId, tidyFiles } from "../src/webchat/files.ts";
import { SentFiles } from "../src/webchat/sent-files.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { blankPng } from "./helpers/pictures.ts";

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;

let site: ChatSite;
let robin: string;
let sam: string;
beforeEach(() => {
  site = new ChatSite();
  robin = site.world.signIn(ROBIN).cookie;
  sam = site.world.signIn(SAM).cookie;
});
afterEach(() => site.close());

const firstFile = async (cookie: string) =>
  (await site.json<ChatPage>("/api/messages", cookie)).messages[0]!.files[0]!.url!;
const status = async (path: string, cookie: string) => (await site.ask(path, { cookie })).status;

describe("a file in the thread", () => {
  test("opens for whoever is in the conversation and nobody else", async () => {
    const files = [{ name: "list.txt", content: "eggs" }];
    site.world.text(dmOf(ROBIN), { from: ROBIN, text: null, atMs: 1.7e12, files });
    const url = await firstFile(robin);
    const res = await site.ask(url, { cookie: robin });
    expect([res.status, await res.text()]).toEqual([200, "eggs"]);
    expect(await status(url, sam)).toBe(404);
  });

  test("on the website side the same is true", async () => {
    const source = join(site.world.dir, "plan.txt");
    writeFileSync(source, "the plan");
    const kept = keepFile(site.world.dataDir, keyOf(ROBIN), source);
    const say = { sessionKey: keyOf(ROBIN), chatGuid: dmOf(ROBIN), body: "", files: [kept] };
    site.world.deps.store.say(say);
    const url = await firstFile(robin);
    expect(await (await site.ask(url, { cookie: robin })).text()).toBe("the plan");
    expect(await status(url, sam)).toBe(404);
  });

  test("is never read from outside the folder Messages keeps", async () => {
    const outside = join(site.world.dir, "secret.txt");
    writeFileSync(outside, "secret");
    const link = join(site.world.dir, "Attachments", "link.txt");
    symlinkSync(outside, link);
    const id = Number(
      (
        site.world.messages
          .query("SELECT ROWID AS id FROM message WHERE guid = ?")
          .get(site.world.text(dmOf(ROBIN), { from: ROBIN, text: "x", atMs: 1.7e12 })) as {
          id: number;
        }
      ).id,
    );
    for (const path of [outside, link, `${site.world.dir}/Attachments/../secret.txt`]) {
      const file = site.world.attach(id, path, "secret.txt");
      expect(await status(`/files/text/${file}`, robin)).toBe(404);
    }
  });
});

describe("what a file may do", () => {
  let url = "";
  const serve = async (
    name: string,
    content: string,
    { query = "", from = null as string | null, into = "" } = {},
  ) => {
    const files = [{ name, content }];
    site.world.text(dmOf(ROBIN), { from, text: null, atMs: Date.now(), files });
    url = (await site.json<ChatPage>("/api/messages", robin)).messages.at(-1)!.files[0]!.url!;
    const headers = into ? { "sec-fetch-dest": into } : {};
    return site.ask(url + query, { cookie: robin, headers });
  };
  const policyOf = (res: Response) => res.headers.get("content-security-policy")!;
  const howOf = (res: Response) => res.headers.get("content-disposition")!.split(";")[0];

  test("a page he made runs cut off from the site", async () => {
    const policy = policyOf(await serve("game.html", "<script>1</script>", { into: "iframe" }));
    expect(policy).toContain("sandbox allow-scripts;");
    expect(policy).toContain("script-src 'unsafe-inline'");
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain("connect-src");
  });

  test("a page anybody else made is shown without its scripts", async () => {
    const how = { from: ROBIN, into: "iframe" };
    const policy = policyOf(await serve("invoice.html", "<script>1</script>", how));
    expect(policy).toStartWith("sandbox; default-src 'none'");
    expect(policy).not.toContain("script");
    // The same of one sent from here.
    const source = join(site.world.dir, "invoice.html");
    writeFileSync(source, "<script>1</script>");
    const kept = keepFile(site.world.dataDir, keyOf(ROBIN), source);
    const said = { sessionKey: keyOf(ROBIN), chatGuid: dmOf(ROBIN), body: "", files: [kept] };
    const { store } = site.world.deps;
    const theirs = { ...said, clientId: "abcdefgh", fromHandle: ROBIN, rowId: 1, atMs: 1 };
    for (const [guid, runs] of [
      [store.say(said).guid, true],
      [store.receive(theirs).message.guid, false],
    ] as const) {
      const headers = { "sec-fetch-dest": "iframe" };
      const res = await site.ask(`/files/website/${guid}/0`, { cookie: robin, headers });
      expect([res.status, policyOf(res).includes("allow-scripts")]).toEqual([200, runs]);
    }
  });

  test("a page opens in a frame of the site and nowhere else", async () => {
    for (const into of ["document", "embed", "empty", ""]) {
      const res = await serve("game.html", "<script>1</script>", { into });
      expect([howOf(res), policyOf(res).includes("allow-scripts")]).toEqual(["attachment", false]);
    }
  });

  test("a file that was read is not kept by the browser; a picture is, and asked about", async () => {
    const kept = async (into: string, query = "") =>
      (await serve("a.txt", "words", { into, query })).headers.get("cache-control");
    for (const into of ["document", "iframe", "empty", "object", ""]) {
      expect(await kept(into)).toBe("no-store");
    }
    expect(await kept("image", "?size=small")).toBe("private, no-cache");
    const sheet = await serve("a.csv", "1,2", { query: "?cells=1" });
    expect(sheet.headers.get("cache-control")).toBe("no-store");
  });

  test("anything else that could run is a download or plain text", async () => {
    const how = async (name: string) => {
      const res = await serve(name, "<svg onload=alert(1)>");
      return [res.headers.get("content-type"), howOf(res)];
    };
    expect(await how("logo.svg")).toEqual(["application/octet-stream", "attachment"]);
    expect(await how("data.xhtml")).toEqual(["application/octet-stream", "attachment"]);
    expect(await how("data.xml")).toEqual(["text/plain; charset=utf-8", "inline"]);
    const asked = await serve("notes.md", "# hi", { query: "?download=1" });
    expect(howOf(asked)).toBe("attachment");
  });

  test("a video can be read in parts, and an unchanged file is not sent twice", async () => {
    const res = await serve("clip.mp4", "0123456789");
    const part = await site.ask(url, { cookie: robin, headers: { range: "bytes=2-5" } });
    expect([part.status, await part.text()]).toEqual([206, "2345"]);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    const again = { "if-none-match": res.headers.get("etag") };
    expect((await site.ask(url, { cookie: robin, headers: again })).status).toBe(304);
    expect((await site.ask(url, { headers: again })).status).toBe(401);
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=20-", 10)).toBe("bad");
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
  });
});

test("a browser signed out from somewhere else is told to forget what it kept", async () => {
  const forgets = async (from?: string) => {
    const res = await site.ask("/files/text/1?size=small", { cookie: from });
    // Its cookie goes as well, or Chrome still has the page behind Back.
    const cookie = res.headers.get("set-cookie")?.includes("Max-Age=0") ?? false;
    return [res.status, res.headers.get("clear-site-data"), cookie];
  };
  expect(await forgets(robin)).toEqual([404, null, false]);
  site.world.deps.access.signOut(keyOf(ROBIN));
  expect(await forgets(robin)).toEqual([401, '"cache", "storage"', true]);
  expect(await forgets()).toEqual([401, null, false]);
});

describe("the library", () => {
  const library = async (cookie = robin) =>
    (await site.json<{ items: LibraryItem[] }>("/api/library", cookie)).items;
  const read = async (item: LibraryItem | undefined, cookie = robin) =>
    (await site.ask(item!.url, { cookie })).text();
  const DAY = 86_400_000;
  const now = Date.now();

  test("holds what changed hands, not what is in his folder", async () => {
    const file = (name: string, content = name) => [{ name, content }];
    const text = (from: string | null, name: string, atMs: number) =>
      site.world.text(dmOf(ROBIN), { from, text: null, atMs, files: file(name) });
    text(null, "guide.pdf", now - 3 * DAY);
    text(ROBIN, "dog.jpg", now - 2 * DAY);
    text(null, "guide.pdf", now - DAY);
    text(null, "x.pluginPayloadAttachment", now - DAY);
    const plan = join(site.world.dir, "plan.md");
    writeFileSync(plan, "the plan");
    const kept = keepFile(site.world.dataDir, keyOf(ROBIN), plan);
    const said = { sessionKey: keyOf(ROBIN), chatGuid: dmOf(ROBIN), body: "", files: [kept] };
    site.world.deps.store.say({ ...said, atMs: now });
    site.world.sandboxFile(ROBIN, "frames/0001.jpg", "x");
    const items = await library();
    expect(items.map((i) => `${i.origin} ${i.kind} ${i.name}`)).toEqual([
      "made file plan.md",
      "made file guide.pdf",
      "sent image dog.jpg",
    ]);
    expect(await read(items[0])).toBe("the plan");
    expect(await library(sam)).toEqual([]);
    for (const item of items) expect(await status(item.url, sam)).toBe(404);
  });

  test("finds a file again when Messages has let go of its own", async () => {
    const at = now - 9 * DAY;
    const files = [{ name: "IMG 1.HEIC", content: "a picture" }];
    site.world.text(dmOf(ROBIN), { from: ROBIN, text: null, atMs: at, files });
    const sent = [{ name: "costs.xlsx", content: "the costs" }];
    site.world.text(dmOf(ROBIN), { from: null, text: null, atMs: at + 1, files: sent });
    const original = site.world.sandboxFile(ROBIN, "shed/costs.xlsx", "the costs");
    const recorded = join(site.world.dir, "Attachments");
    const [picture] = readdirSync(recorded).filter((f) => f.endsWith(".HEIC"));
    const [copy] = receivedCopies(sandboxDir(keyOf(ROBIN)), join(recorded, picture!), new Date(at));
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, "a picture");
    utimesSync(original, new Date(at), new Date(at));
    new SentFiles(site.world.deps.store.db).add(keyOf(ROBIN), original, at);
    for (const f of readdirSync(recorded)) rmSync(join(recorded, f));

    const [costs, photo] = await library();
    expect([await read(costs), await read(photo)]).toEqual(["the costs", "a picture"]);

    // Worked on since: not the file that was sent, so it is not shown as it.
    for (const now of ["the costs, and more", "the c0sts"]) {
      writeFileSync(original, now);
      expect(await status(costs!.url, robin)).toBe(404);
    }
  });
});

describe("sending a file", () => {
  const upload = (name: string, body: string | Uint8Array, headers = {}) =>
    site.ask("/api/uploads", {
      cookie: robin,
      body,
      headers: { "x-file-name": encodeURIComponent(name), ...headers },
    });
  const send = (cookie: string, files: string[]) =>
    site.ask("/api/messages", { cookie, json: { id: crypto.randomUUID(), text: "", files } });

  test("it travels with the message, under a safe name", async () => {
    const res = await upload("../../../etc/pass\u202ewd.txt", "hello");
    const { id, name } = (await res.json()) as Uploaded;
    expect(name).toBe("passwd.txt");
    expect((await send(robin, [id])).status).toBe(200);
    const [file] = site.daemon.submitted[0]!.files;
    expect(await Bun.file(file!.path).text()).toBe("hello");
    expect(file!.path).toStartWith(join(site.world.dataDir, "webchat"));
  });

  test("nobody can send, or guess at, another person's", async () => {
    const { id } = (await (await upload("mine.txt", "mine")).json()) as Uploaded;
    expect((await send(sam, [id])).status).toBe(400);
    expect((await send(robin, ["../../db"])).status).toBe(400);
    expect(site.daemon.submitted).toEqual([]);
  });

  test("one over the limit is refused and leaves nothing behind", async () => {
    site.world.deps.config.webchat.max_upload_mb = 1;
    site.close();
    site = new ChatSite();
    robin = site.world.signIn(ROBIN).cookie;
    const limit = site.world.deps.config.webchat.max_upload_mb * 1024 * 1024;
    const res = await upload("big.bin", new Uint8Array(limit + 1));
    expect(res.status).toBe(413);
    const folder = join(site.world.dataDir, "webchat");
    const left = existsSync(folder)
      ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      : [];
    expect(left).toEqual([]);
  });

  test("an upload nobody sent is gone in a day; what was sent stays", async () => {
    const { dataDir, deps } = site.world;
    const key = keyOf(ROBIN);
    const [sent, left, fresh] = ["a", "b", "c"].map((name) => {
      const source = join(dataDir, name);
      writeFileSync(source, "12345");
      return keepFile(dataDir, key, source);
    }) as [ReturnType<typeof keepFile>, ReturnType<typeof keepFile>, ReturnType<typeof keepFile>];
    deps.store.say({ sessionKey: key, chatGuid: dmOf(ROBIN), body: "", files: [sent] });
    const old = new Date(Date.now() - 25 * 3_600_000);
    for (const f of [sent, left]) utimesSync(dirname(f.path), old, old);
    expect([...deps.store.fileSlots(key)]).toEqual([slotId(sent.path)]);
    expect(tidyFiles(dataDir, key, deps.store.fileSlots(key))).toBe(1);
    expect([sent, left, fresh].map((f) => existsSync(f.path))).toEqual([true, false, true]);
  });

  test("many begun at once cannot each take the last of the room", async () => {
    const source = join(site.world.dataDir, "big");
    writeFileSync(source, "");
    const nearlyAll = 4 * 1024 ** 3 - 25;
    truncateSync(keepFile(site.world.dataDir, keyOf(ROBIN), source).path, nearlyAll);
    const body = "0123456789";
    const headers = { "content-length": `${body.length}` };
    const all = await Promise.all(
      Array.from({ length: 10 }, (_, i) => upload(`${i}.txt`, body, headers)),
    );
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, ...Array(8).fill(507)]);
  });

  test("a full disk is an answer, not the end of the server", async () => {
    // Every write past 4 KB fails in this process, as it does when no room is left.
    const child = await runCommand([
      "sh",
      "-c",
      'trap "" XFSZ; ulimit -f 8; exec "$0" "$1" "$2"',
      process.execPath,
      join(import.meta.dir, "fixtures/upload-to-full-disk.ts"),
      site.world.dataDir,
    ]);
    expect(child.stdout).toBe("refused, still here, nothing left behind\n");
    expect(child.code).toBe(0);
  });

  test("one conversation cannot fill the disk, from however many browsers", async () => {
    const source = join(site.world.dataDir, "big");
    writeFileSync(source, "");
    // Takes no room on the disk: only its length is large.
    truncateSync(keepFile(site.world.dataDir, keyOf(ROBIN), source).path, 5 * 1024 ** 3);
    expect((await upload("one.txt", "1")).status).toBe(507);
    const statuses: number[] = [];
    for (let i = 0; i < 42; i++) {
      const { cookie } = site.world.signIn(SAM);
      statuses.push((await site.ask("/api/uploads", { cookie, body: "1" })).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(40);
    expect(statuses.slice(40)).toEqual([429, 429]);
  });
});

test("a picture that claims to be enormous is never unpacked", async () => {
  const previews = new Previews(site.world.dataDir);
  const made = async (side: number) => {
    const path = join(site.world.dataDir, `${side} pixelWidth: 1 pixelHeight: 1 .png`);
    writeFileSync(path, blankPng(side, side, { ballast: 300_000 }));
    return (await previews.of(keyOf(ROBIN), path, "small")) !== path;
  };
  expect(await made(1_000)).toBe(true);
  expect(await made(10_400)).toBe(false);
});
