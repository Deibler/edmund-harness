import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../../src/mcp/context.ts";
import { uploadHandler } from "../src/server.ts";
import {
  type Arrived,
  CHUNK_BYTES,
  Uploads,
  knownSessions,
  sessionForToken,
  uploadToken,
} from "../src/store.ts";
import { uploadTools } from "../tools.ts";

const roots: string[] = [];
function fresh() {
  const root = mkdtempSync(join(tmpdir(), "uploads-test-"));
  roots.push(root);
  const dataDir = join(root, "data");
  const folders = join(root, "sandbox");
  const uploads = new Uploads(
    dataDir,
    (s) => join(folders, s.replace(/[^a-z0-9]/gi, "_"), "uploads"),
    () => 1e15,
  );
  return { root, dataDir, folders, uploads };
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const DM = "imessage:dm:+15555550100";
const bytes = (n: number, seed = 7) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255;
  return b;
};
const piece = (all: Uint8Array, i: number) =>
  all.subarray(i * CHUNK_BYTES, Math.min(all.length, (i + 1) * CHUNK_BYTES));
const ok = <T extends object>(r: T | { error: string; status: number }): T => {
  if ("error" in r) throw new Error(`unexpected failure: ${r.error}`);
  return r as T;
};

describe("links", () => {
  test("one stable token per chat, and only it opens the page", () => {
    const { dataDir } = fresh();
    const a = uploadToken(dataDir, DM);
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(uploadToken(dataDir, DM)).toBe(a);
    const b = uploadToken(dataDir, "imessage:dm:+15555550101");
    expect(b).not.toBe(a);
    expect(sessionForToken(dataDir, a)).toBe(DM);
    expect(sessionForToken(dataDir, "0".repeat(32))).toBeNull();
    expect(sessionForToken(dataDir, "../etc")).toBeNull();
    expect(knownSessions(dataDir).sort()).toEqual([DM, "imessage:dm:+15555550101"]);
  });

  test("a token from another data dir does not leak through the cache", () => {
    const one = fresh();
    const two = fresh();
    const t = uploadToken(one.dataDir, DM);
    expect(sessionForToken(one.dataDir, t)).toBe(DM);
    expect(sessionForToken(two.dataDir, t)).toBeNull();
  });

  test("the links are kept with the secrets, readable by the owner only", () => {
    const { dataDir } = fresh();
    uploadToken(dataDir, DM);
    expect(statSync(join(dataDir, "secrets", "upload-links.json")).mode & 0o777).toBe(0o600);
  });
});

describe("pieces", () => {
  test("a multi-piece file arrives whole, sent out of order", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const file = bytes(CHUNK_BYTES * 2 + 1234);
    const s = ok(
      uploads.start(token, {
        name: "GX010042.MP4",
        size: file.length,
        type: "video/mp4",
        lastModified: 1,
      }),
    );
    expect(s.have).toEqual([]);
    expect(s.chunkBytes).toBe(CHUNK_BYTES);
    for (const i of [2, 0, 1]) ok(uploads.put(token, s.id, i, piece(file, i)));
    const done = ok(uploads.finish(token, s.id)) as Arrived;
    expect(done.fresh).toBe(true);
    expect(done.name).toMatch(/^\d{4}-\d{2}-\d{2}_GX010042\.mp4$/i);
    expect(done.bytes).toBe(file.length);
    expect(Buffer.compare(readFileSync(done.path), Buffer.from(file))).toBe(0);
    expect(existsSync(join(done.path, ".."))).toBe(true);
  });

  test("a reloaded page picks up where it stopped", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const file = bytes(CHUNK_BYTES + 10);
    const meta = { name: "a.mov", size: file.length, type: "video/quicktime", lastModified: 5 };
    const s = ok(uploads.start(token, meta));
    ok(uploads.put(token, s.id, 1, piece(file, 1)));
    const again = ok(uploads.start(token, meta));
    expect(again.id).toBe(s.id);
    expect(again.have).toEqual([1]);
    expect(uploads.finish(token, s.id)).toMatchObject({ status: 409 });
    ok(uploads.put(token, s.id, 0, piece(file, 0)));
    expect(ok(uploads.finish(token, s.id)).fresh).toBe(true);
  });

  test("finishing twice or picking the same file again makes no second copy", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const file = bytes(500);
    const meta = { name: "pic.jpg", size: file.length, type: "image/jpeg", lastModified: 9 };
    const s = ok(uploads.start(token, meta));
    ok(uploads.put(token, s.id, 0, file));
    const first = ok(uploads.finish(token, s.id)) as Arrived;
    expect(ok(uploads.finish(token, s.id))).toMatchObject({ fresh: false, path: first.path });
    const again = ok(uploads.start(token, meta));
    expect(again.have).toEqual([0]);
    expect(ok(uploads.finish(token, again.id))).toMatchObject({ fresh: false, path: first.path });
    expect(readdirSync(join(first.path, "..")).filter((f) => !f.startsWith("."))).toHaveLength(1);
  });

  test("two different files with one name both land", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const paths = [1, 2].map((n) => {
      const file = bytes(100 + n, n);
      const s = ok(
        uploads.start(token, { name: "IMG_0001.HEIC", size: file.length, lastModified: n }),
      );
      ok(uploads.put(token, s.id, 0, file));
      return (ok(uploads.finish(token, s.id)) as Arrived).path;
    });
    expect(paths[0]).not.toBe(paths[1]);
    expect(paths[1]).toMatch(/_IMG_0001-2\.heic$/i);
  });

  test("refuses what doesn't fit", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    expect(uploads.start("f".repeat(32), { name: "x", size: 1 })).toMatchObject({ status: 404 });
    expect(uploads.start(token, { name: "", size: 1 })).toMatchObject({ status: 400 });
    expect(uploads.start(token, { name: "x", size: 0 })).toMatchObject({ status: 400 });
    expect(uploads.start(token, { name: "x", size: 65 * 1024 ** 3 })).toMatchObject({
      status: 413,
    });
    const s = ok(uploads.start(token, { name: "x", size: CHUNK_BYTES + 5, lastModified: 1 }));
    expect(uploads.put(token, s.id, 0, bytes(10))).toMatchObject({ status: 400 });
    expect(uploads.put(token, s.id, 2, bytes(5))).toMatchObject({ status: 400 });
    expect(uploads.put(token, "a".repeat(24), 0, bytes(5))).toMatchObject({ status: 404 });
    expect(uploads.put(token, "../../x", 0, bytes(5))).toMatchObject({ status: 404 });
  });

  test("a full disk says so before anything is written", () => {
    const { dataDir, root } = fresh();
    const uploads = new Uploads(
      dataDir,
      () => join(root, "full"),
      () => 5 * 1024 ** 3,
    );
    const token = uploadToken(dataDir, DM);
    expect(uploads.start(token, { name: "big.mp4", size: 1024 })).toMatchObject({ status: 507 });
    expect(existsSync(join(root, "full"))).toBe(false);
  });

  test("a name can't climb out of the folder", () => {
    const { dataDir, uploads, folders } = fresh();
    const token = uploadToken(dataDir, DM);
    const s = ok(uploads.start(token, { name: "../../../etc/passwd", size: 3 }));
    ok(uploads.put(token, s.id, 0, bytes(3)));
    const done = ok(uploads.finish(token, s.id)) as Arrived;
    expect(done.path.startsWith(folders)).toBe(true);
    expect(done.name).not.toContain("/");
  });

  test("sweep drops abandoned pieces only", () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const s = ok(uploads.start(token, { name: "half.mp4", size: CHUNK_BYTES + 1 }));
    expect(uploads.sweep([DM], 3_600_000)).toBe(0);
    expect(uploads.sweep([DM], 3_600_000, Date.now() + 2 * 3_600_000)).toBe(1);
    expect(uploads.put(token, s.id, 0, bytes(CHUNK_BYTES))).toMatchObject({ status: 404 });
  });
});

describe("handler", () => {
  test("page, start, pieces and finish over HTTP", async () => {
    const { dataDir, uploads } = fresh();
    const token = uploadToken(dataDir, DM);
    const seen: Arrived[] = [];
    const handle = uploadHandler(dataDir, uploads, (f) => seen.push(f));
    const at = (p: string, init?: RequestInit) =>
      handle(new Request(`http://x/upload/${token}/${p}`, init));

    const page = await at("");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("Send files to Edmund");
    expect((await handle(new Request(`http://x/upload/${"0".repeat(32)}/`))).status).toBe(404);
    expect((await handle(new Request("http://x/upload/nope/"))).status).toBe(404);

    const file = bytes(CHUNK_BYTES + 77);
    const s = (await (
      await at("start", {
        method: "POST",
        body: JSON.stringify({ name: "clip.mp4", size: file.length, type: "video/mp4" }),
      })
    ).json()) as { id: string };
    expect(s.id).toMatch(/^[a-f0-9]{24}$/);
    for (const i of [0, 1]) {
      const r = await at(`chunk/${s.id}/${i}`, { method: "PUT", body: piece(file, i) });
      expect(r.status).toBe(200);
    }
    const tooBig = await at(`chunk/${s.id}/0`, {
      method: "PUT",
      body: bytes(10),
      headers: { "content-length": String(CHUNK_BYTES + 1) },
    });
    expect(tooBig.status).toBe(413);
    const fin = await at(`finish/${s.id}`, { method: "POST" });
    expect(fin.status).toBe(200);
    expect(await fin.json()).toMatchObject({ bytes: file.length });
    expect((await at(`finish/${s.id}`, { method: "POST" })).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sessionKey).toBe(DM);
  });
});

describe("upload_link", () => {
  const tool = (sessionKey: string, origin: string | undefined, dataDir: string) =>
    uploadTools({
      sessionKey,
      dataDir,
      config: { shelf: { origin } },
    } as unknown as ToolContext)[0]!;
  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

  test("gives a DM its own link on the public host", async () => {
    const { dataDir } = fresh();
    const r = await tool(DM, "https://edmund.example.com/", dataDir).handler({});
    const token = uploadToken(dataDir, DM);
    expect(text(r)).toStartWith(`https://edmund.example.com/upload/${token}/`);
  });

  test("refuses groups and a missing host", async () => {
    const { dataDir } = fresh();
    const g = await tool("imessage:group:chat123", "https://edmund.example.com", dataDir).handler(
      {},
    );
    expect((g as { isError?: boolean }).isError).toBe(true);
    const none = await tool(DM, "", dataDir).handler({});
    expect((none as { isError?: boolean }).isError).toBe(true);
    expect(knownSessions(dataDir)).toEqual([]);
  });
});
