/**
 * A link to the website, as Edmund writes it and as it reaches the person: it
 * signs them in, nobody else's does, and he never has what does it.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const texted: { text?: string; to: string }[] = [];
const real = await import("../src/imessage/send.ts");
mock.module("../src/imessage/send.ts", () => ({
  ...real,
  sendMessage: async (m: { text?: string; to: string }) => {
    texted.push(m);
    return { ok: true };
  },
}));

const { deliverReply } = await import("../src/channels/deliver.ts");
const { messageTools } = await import("../src/mcp/tools/message.ts");
const { ConfigSchema } = await import("../src/config/config.ts");
const { loadPortalSecret } = await import("../src/portal/token.ts");
const { EchoCache } = await import("../src/sessions/echo-cache.ts");
const { shownSignIn, withoutSignIn } = await import("../src/util/sign-in-text.ts");
const { accessFor, invitationLasts } = await import("../src/webchat/access.ts");
const { signedLinks } = await import("../src/webchat/signed-links.ts");
type ToolContext = import("../src/mcp/context.ts").ToolContext;

const SITE = "https://chat.example.com";
const JOB = `${SITE}/job/d5wr10a8vqyt72pafpson3zgf`;
const ROBIN = "+15550100001";
const SAM = "+15550100002";
const STRANGER = "+15550100009";
const GROUP = "any;+;chat5550100";

let dataDir: string;
let echoes: InstanceType<typeof EchoCache>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "signed-links-"));
  echoes = new EchoCache();
  texted.length = 0;
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const configWith = (webchat: object = {}) =>
  ConfigSchema.parse({
    paths: { data_dir: dataDir, chat_db: join(dataDir, "none.db") },
    self: { handles: [] },
    identity: {},
    allowlist: { dm: [ROBIN, SAM], groups: [GROUP] },
    webchat: { enabled: true, origin: SITE, groups: true, ...webchat },
  });
const sign = (text: string, handle = ROBIN, over: { isGroup?: boolean; webchat?: object } = {}) =>
  signedLinks(
    [text],
    { handle, isGroup: over.isGroup ?? false },
    { config: configWith(over.webchat), dataDir },
  )[0]!;

const keyIn = (text: string) => /#([\w-]{43})(?![\w-])/.exec(text)?.[1];
const codeIn = (text: string) => /If it asks for a code: (\S{11})$/.exec(text)?.[1];
const access = () => accessFor(configWith().webchat, dataDir, loadPortalSecret(dataDir));
/** Whose conversation it opens, using it up. */
const opens = (by: { ticket: string } | { code: string }) => {
  const store = access();
  try {
    return store.redeem(by);
  } finally {
    store.close();
  }
};
const invitations = () => {
  const store = access();
  try {
    // biome-ignore lint/suspicious/noExplicitAny: what is stored, which nothing else asks for.
    return (store as any).db.query("SELECT COUNT(*) AS n FROM invitations").get().n as number;
  } finally {
    store.close();
  }
};

describe("a link in a text", () => {
  test("to a job opens the conversation of whoever the text goes to, once", () => {
    const sent = sign(`On it.\n\n${JOB}`);
    expect(sent).toStartWith(`On it.\n\n${JOB}#`);
    const ticket = keyIn(sent)!;
    expect(opens({ ticket })).toBe(`imessage:dm:${ROBIN}`);
    expect(opens({ ticket })).toBeNull();
    expect(opens({ ticket: keyIn(sign(JOB, SAM))! })).toBe(`imessage:dm:${SAM}`);
  });

  test("has the code under it, which is the same invitation", () => {
    const sent = sign(`On it.\n\n${JOB}`);
    expect(opens({ code: codeIn(sent)! })).toBe(`imessage:dm:${ROBIN}`);
    expect(opens({ ticket: keyIn(sent)! })).toBeNull();
  });

  test("to the site itself is an invitation", () => {
    for (const link of [SITE, `${SITE}/`, `${SITE}/open`, `${SITE}/open#hidden`]) {
      const sent = sign(`Here: ${link}`);
      expect(sent).toStartWith(`Here: ${SITE}/open#${keyIn(sent)}\n\nIf it asks`);
    }
  });

  test("is found among other words, and several have one key and one code", () => {
    const sent = sign(`The first (${JOB}), and ${JOB}. Then ${SITE}/!`);
    const ticket = keyIn(sent)!;
    expect(sent).toStartWith(
      `The first (${JOB}#${ticket}), and ${JOB}#${ticket}. Then ${SITE}/open#${ticket}!`,
    );
    expect(sent.match(/If it asks/g)).toHaveLength(1);
    expect(invitations()).toBe(1);
  });

  test("has its code under the last of the texts that has one", () => {
    const to = { handle: ROBIN, isGroup: false };
    const parts = signedLinks([JOB, `and ${JOB}`, "Bye"], to, { config: configWith(), dataDir });
    expect(parts.map((p) => codeIn(p) !== undefined)).toEqual([false, true, false]);
    expect(keyIn(parts[0]!)).toBe(keyIn(parts[1]!)!);
  });
});

describe("a link in a text to a group", () => {
  const opensGroup = (key: string) => {
    const store = access();
    try {
      return store.groupOf(key);
    } finally {
      store.close();
    }
  };
  const inGroup = (text: string) => sign(text, GROUP, { isGroup: true });

  test("opens the group's page any number of times, and signs nobody in", () => {
    for (const link of [JOB, `${SITE}/group`]) {
      const sent = inGroup(`On it.\n\n${link}`);
      const key = keyIn(sent)!;
      // No code either: there is nothing to type one into.
      expect(sent).toBe(`On it.\n\n${link}#${key}`);
      for (let i = 0; i < 2; i++) expect(opensGroup(key)).toBe(`imessage:group:${GROUP}`);
      expect(opens({ ticket: key })).toBeNull();
    }
    expect(invitations()).toBe(0);
  });

  test("is no way into anybody's conversation, and a person's link is none into a group", () => {
    // The site itself opens a conversation, which a group has none of there.
    for (const link of [SITE, `${SITE}/open`]) expect(inGroup(link)).toBe(link);
    expect(sign(`${SITE}/group`)).toBe(`${SITE}/group`);
    expect(opensGroup(keyIn(sign(JOB))!)).toBeNull();
  });

  test("is read back without its key, wherever in the page it was copied", () => {
    for (const text of [JOB, `${SITE}/group`, `Here (${SITE}/group), and ${JOB}.`]) {
      expect(withoutSignIn(inGroup(text))).toBe(text);
    }
    const copied = `${inGroup(`${SITE}/group`)}/agent/agent_1_2 look at this`;
    expect(withoutSignIn(copied)).toBe(`${SITE}/group look at this`);
  });
});

describe("nothing is added", () => {
  const same = (text: string, ...rest: [string?, Parameters<typeof sign>[2]?]) => {
    expect(sign(text, ...rest)).toBe(text);
  };
  // Or each of these would pass where nothing is ever signed.
  beforeEach(() => {
    expect(keyIn(sign(JOB))).toBeDefined();
    const store = access();
    store.signOut(`imessage:dm:${ROBIN}`);
    store.close();
    expect(invitations()).toBe(0);
  });
  test("where the person may not open the site", () => {
    // Groups have no page here, and what is one is not read from the id.
    same(JOB, GROUP, { isGroup: true, webchat: { groups: false } });
    same(JOB, "any;+;stranger", { isGroup: true });
    same(JOB, ROBIN, { isGroup: true });
    same(JOB, GROUP);
    same(JOB, STRANGER);
    same(JOB, ROBIN, { webchat: { enabled: false } });
    same(JOB, ROBIN, { webchat: { origin: "http://chat.example.com" } });
    expect(invitations()).toBe(0);
  });

  test("to an address that is not one of these", () => {
    for (const other of [
      "https://chat.example.com.evil.example/job/abc",
      "https://chat.example.community",
      "https://chat.example.com:8443/",
      "https://chat.example.com@evil.example/",
      `${JOB}/card.jpg`,
      `${JOB}?x=1`,
      `${SITE}/#topics`,
      "go to chat.example.com and type it in",
      "https://evil.example/?next=chat.example.com/open",
    ]) {
      same(other);
    }
    expect(invitations()).toBe(0);
  });

  test("when it cannot be made: the text goes as it is", () => {
    const to = { handle: ROBIN, isGroup: false };
    const broken = { config: configWith(), dataDir: "/dev/null/nowhere" };
    expect(signedLinks([JOB], to, broken)).toEqual([JOB]);
  });
});

describe("on its way out", () => {
  const said = `Started.\n\n${JOB}`;
  const to = { to: ROBIN, isGroup: false, chatGuid: `any;-;${ROBIN}` };

  test("a reply is signed, and what is kept of it is what he wrote", async () => {
    const out = await deliverReply({ ...to, text: said }, configWith(), echoes);
    expect(texted).toHaveLength(1);
    expect(opens({ ticket: keyIn(texted[0]!.text!)! })).toBe(`imessage:dm:${ROBIN}`);
    expect(out.sentChunks).toEqual([said]);
    // Its own echo is known by the text that went.
    expect(echoes.isEcho(texted[0]!.text!)).toBe(true);
  });

  test("to a group it has the group's key, whoever the turn was about", async () => {
    const group = { to: GROUP, isGroup: true, chatGuid: GROUP };
    const out = await deliverReply({ ...group, text: said }, configWith(), echoes);
    expect(texted.map((m) => m.text)).toEqual([`${said}#${keyIn(texted[0]!.text!)}`]);
    expect(out.sentChunks).toEqual([said]);
    expect(invitations()).toBe(0);
  });

  test("a text sent in the middle of a turn is signed, and he is not told the key", async () => {
    const ctx = {
      sessionKey: `imessage:dm:${ROBIN}`,
      chatGuids: [to.chatGuid],
      sandboxPath: dataDir,
      config: configWith(),
      dataDir,
    } as unknown as ToolContext;
    const send = messageTools(ctx).find((t) => t.name === "send_message")!;
    const res = await send.handler({ text: said });
    const key = keyIn(texted[0]!.text!)!;
    expect(opens({ ticket: key })).toBe(`imessage:dm:${ROBIN}`);
    expect(JSON.stringify(res)).not.toContain(key.slice(0, 12));
  });
});

describe("read back", () => {
  test("it is the text he wrote, or he would write the rest by hand", () => {
    for (const text of [`On it.\n\n${JOB}`, `(${JOB}) and more after it`, JOB]) {
      expect(withoutSignIn(sign(text))).toBe(text);
      // As a reaction or a quote repeats it.
      expect(withoutSignIn(`Loved “${sign(text)}”`, false)).toBe(`Loved “${text}”`);
      expect(shownSignIn(sign(text))).toBe(text);
    }
  });

  test("on the website a text with the site's address in it is still that text", () => {
    expect(shownSignIn(sign(`It is all at ${SITE}/ now.`))).toBe(`It is all at ${SITE}/ now.`);
    expect(shownSignIn(sign(SITE))).toBe("A link to sign in to this website.");
    expect(shownSignIn(`Loved “${sign(SITE).split("\n")[0]}”`)).toBe(
      "A link to sign in to this website.",
    );
  });
});

test("how long it lasts is said as people say it", () => {
  expect([30, 60, 90, 120, 1_440].map(invitationLasts)).toEqual([
    "30 minutes",
    "an hour",
    "90 minutes",
    "2 hours",
    "a day",
  ]);
  expect(configWith().webchat.link_minutes).toBe(1_440);
});

/**
 * Everything here that texts somebody, and how many of its sends are signed. A
 * new one is not on this list, and so has to sign what it sends or say why not.
 */
const SENDERS: Record<string, { sends: number; signed: number; because?: string }> = {
  "src/channels/deliver.ts": { sends: 1, signed: 1 },
  "src/mcp/tools/message.ts": {
    sends: 4,
    signed: 2,
    because: "the other two are a place on the map, and the note before it",
  },
  "src/mcp/tools/website.ts": { sends: 2, signed: 0, because: "the invitation itself" },
  "src/imessage/actions/groups.ts": {
    sends: 1,
    signed: 0,
    because: "the first words of a new chat, below the website and nearly always a group",
  },
  "integrations/printer/tools/approval.ts": {
    sends: 1,
    signed: 0,
    because: "its own words about a print",
  },
  "integrations/printer/tools/approvers.ts": {
    sends: 1,
    signed: 0,
    because: "its own words about who approves",
  },
  "dashboard/server/routes/messages.ts": {
    sends: 1,
    signed: 0,
    because: "what the operator typed by hand",
  },
};

test("everything that sends a text signs its links, or is on the list with a reason", () => {
  const root = join(import.meta.dir, "..");
  const count = (source: string, call: RegExp) => source.match(call)?.length ?? 0;
  const found = Object.fromEntries(
    ["src", "integrations", "dashboard/server", "cli", "scripts"]
      .flatMap((dir) => [...new Bun.Glob(`${dir}/**/*.ts`).scanSync({ cwd: root })])
      .filter((file) => !file.includes("node_modules"))
      .map((file) => {
        const source = readFileSync(join(root, file), "utf8");
        const sends = count(source, /(?<!function )(?<!\w)sendMessage\(\{/g);
        return [file, { sends, signed: count(source, /(?<!\w)signedLinks\(/g) }] as const;
      })
      .filter(([, { sends }]) => sends > 0),
  );
  const listed = Object.entries(SENDERS).map(([file, { sends, signed }]) => [
    file,
    { sends, signed },
  ]);
  expect(found).toEqual(Object.fromEntries(listed));
});
