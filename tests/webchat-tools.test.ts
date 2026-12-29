/**
 * The tools of a conversation that may be opened on the website: where a send
 * goes, and that the way in is never shown to the model.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const texted: { text?: string; to: string; chatGuid?: string }[] = [];
const real = await import("../src/imessage/send.ts");
mock.module("../src/imessage/send.ts", () => ({
  ...real,
  sendMessage: async (m: { text?: string; to: string; chatGuid?: string }) => {
    texted.push(m);
    return { ok: true };
  },
}));

const { ConfigSchema } = await import("../src/config/config.ts");
const { onWebsite, websiteTools } = await import("../src/mcp/tools/website.ts");
const { messageTools } = await import("../src/mcp/tools/message.ts");
const { withoutSignIn } = await import("../src/util/sign-in-text.ts");
const { AccessStore } = await import("../src/webchat/access.ts");
const { SentFiles } = await import("../src/webchat/sent-files.ts");
const { WebChatStore } = await import("../src/webchat/store.ts");
const { loadPortalSecret } = await import("../src/portal/token.ts");
type ToolContext = import("../src/mcp/context.ts").ToolContext;

const HANDLE = "+15550100001";
const KEY = `imessage:dm:${HANDLE}`;
const GUID = `any;-;${HANDLE}`;

let dataDir: string;
let store: InstanceType<typeof WebChatStore>;

const context = (over: Record<string, unknown> = {}, webchat: Record<string, unknown> = {}) =>
  ({
    config: ConfigSchema.parse({
      self: { handles: [] },
      allowlist: { dm: [HANDLE] },
      identity: {},
      outbound: { mode: "*" },
      webchat: { enabled: true, origin: "https://chat.example.com", ...webchat },
    }),
    sessionKey: KEY,
    chatGuids: [GUID],
    sandboxPath: join(dataDir, "sandbox"),
    dataDir,
    guestTier: null,
    sessionTier: "operator",
    ...over,
  }) as unknown as ToolContext;

const toolsOf = (ctx: ToolContext) => onWebsite(messageTools(ctx), ctx);
const call = async (ctx: ToolContext, name: string, args: Record<string, unknown>) => {
  const tool = [...toolsOf(ctx), ...websiteTools(ctx)].find((t) => t.name === name)!;
  const out = await tool.handler(tool.inputSchema.parse(args));
  return { text: (out.content[0] as { text: string }).text, isError: out.isError === true };
};
const onSite = () => store.page(KEY, Number.MAX_SAFE_INTEGER, 20);

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-tools-"));
  mkdirSync(join(dataDir, "sandbox"));
  store = new WebChatStore(dataDir);
  texted.length = 0;
});
afterEach(() => {
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("send_message", () => {
  test("goes where the turn is answering, and where it is told to", async () => {
    await call(context(), "send_message", { text: "by text" });
    expect(texted.map((m) => m.text)).toEqual(["by text"]);
    expect(onSite()).toEqual([]);

    store.openTurn(KEY, GUID);
    await call(context(), "send_message", { text: "**on the site**" });
    expect(texted).toHaveLength(1);
    expect(onSite().map((m) => m.body)).toEqual(["**on the site**"]);

    // "Text me that": from the website, to their phone.
    await call(context(), "send_message", { text: "to your phone", where: "messages" });
    expect(texted.map((m) => m.text)).toEqual(["by text", "to your phone"]);
    expect(texted[1]!.chatGuid).toBe(GUID);
    expect(onSite()).toHaveLength(1);

    store.closeTurn(KEY);
    await call(context(), "send_message", { text: "back there", where: "website" });
    expect(onSite()).toHaveLength(2);
    expect(texted).toHaveLength(2);
  });
});

test("a file sent there is kept as it was sent", async () => {
  store.openTurn(KEY, GUID);
  const path = join(dataDir, "sandbox", "chart.svg");
  writeFileSync(path, "first");
  await call(context(), "send_attachment", { file_path: path, caption: "Here" });
  writeFileSync(path, "second");
  const [m] = onSite();
  expect(m!.body).toBe("Here");
  expect(m!.files[0]!.name).toBe("chart.svg");
  expect(readFileSync(m!.files[0]!.path, "utf8")).toBe("first");
  expect(texted).toEqual([]);
});

test("a file sent in Messages is noted with where it came from", async () => {
  const path = join(dataDir, "sandbox", "costs.csv");
  writeFileSync(path, "1,2");
  await call(context(), "send_attachment", { file_path: path });
  const sent = new SentFiles(store.db);
  expect(sent.places(KEY, "costs.csv", 3).map((p) => p.path)).toEqual([path]);
  expect(sent.places("imessage:dm:+15550100002", "costs.csv", 3)).toEqual([]);
  expect(sent.places(KEY, "costs.csv", 4)).toEqual([]);
});

test("a file the send tools may not touch is refused there too", async () => {
  store.openTurn(KEY, GUID);
  const secret = join(process.env.HOME!, ".ssh", "id_ed25519");
  const out = await call(context(), "send_attachment", { file_path: secret });
  expect(out.isError).toBe(true);
  expect(onSite()).toEqual([]);
});

test("a place becomes a link, and there is no tapback to give", async () => {
  store.openTurn(KEY, GUID);
  await call(context(), "send_location", { name: "Blue [Cafe]", address: "1 Main St" });
  expect(onSite()[0]!.body).toMatch(/^\[Blue Cafe\]\(https:\/\/maps\.apple\.com\/\S+\)$/);
  const react = await call(context(), "react", { reaction: "like" });
  expect(react.isError).toBe(true);
  expect(react.text).toContain("no tapbacks");
});

describe("the sign-in link", () => {
  test("goes to the person's own chat and never to the model", async () => {
    const out = await call(context(), "send_chat_link", {});
    expect(texted.every((m) => m.to === HANDLE && m.chatGuid === GUID)).toBe(true);
    const ticket = /^https:\/\/chat\.example\.com\/open#(\S{40,})$/.exec(texted[0]!.text!)![1]!;
    const code = /enter (\S+)\. /.exec(texted[1]!.text!)![1]!;
    expect(out.text).not.toContain(ticket);
    expect(out.text).not.toContain(code);
    expect(out.text).not.toContain("https://");
    // As they are read back, whoever quotes them: other words here would not be known for what they are.
    for (const ours of [true, false]) {
      const read = texted.map((m) => withoutSignIn(m.text!, ours)).join(" ");
      expect(read).not.toContain(ticket);
      expect(read).not.toContain(code);
    }

    const access = new AccessStore(dataDir, loadPortalSecret(dataDir), {
      linkMinutes: 30,
      idleDays: 14,
      maxDays: 90,
    });
    expect(access.redeem({ ticket })).toBe(KEY);
    access.addDevice(KEY, "Chrome on Windows");
    const listed = await call(context(), "website_sign_ins", {});
    expect(listed.text).toContain("Chrome on Windows");
    expect((await call(context(), "website_sign_ins", { sign_out: "all" })).text).toBe(
      "signed out 1",
    );
    expect(access.devices(KEY)).toEqual([]);
    access.close();
  });

  test("exists only where the site can be opened", () => {
    const names = (ctx: ToolContext) => websiteTools(ctx).map((t) => t.name);
    expect(names(context())).toEqual(["send_chat_link", "website_sign_ins"]);
    expect(names(context({ sessionKey: "imessage:group:chat-family" }))).toEqual([]);
    expect(names(context({ sessionKey: `sms:dm:${HANDLE}` }))).toEqual([]);
    expect(names(context({}, { enabled: false }))).toEqual([]);
    expect(names(context({}, { origin: "http://chat.example.com" }))).toEqual([]);
  });

  test("everywhere else the send tools are exactly what they were", () => {
    const off = context({}, { enabled: false });
    const plain = messageTools(off);
    expect(onWebsite(plain, off)).toBe(plain);
  });
});
