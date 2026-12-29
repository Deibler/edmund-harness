/**
 * Parts of the system prompt that are for some people and not others
 * (`[[prompt_sections]]`, `[audiences]`).
 *
 * The home notes used to be in every conversation but a guest's: the address,
 * the rent and the landlord, though 78 of 83 group chats had somebody from
 * outside the house in them (2026-12-29). Each test here asks what one kind of conversation is told, by
 * building its prompt.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPromptSections, parseAudienceEntry } from "../src/config/audiences.ts";
import { type Config, ConfigSchema, loadConfig } from "../src/config/config.ts";
import { getGuestStore } from "../src/guests/store.ts";
import { promptSectionTools } from "../src/mcp/tools/prompt-sections.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { personaFingerprint } from "../src/model/persona.ts";
import { promptFingerprint, setGroupMembers } from "../src/model/prompt-sections.ts";
import { buildSystemPrompt } from "../src/model/system-prompt.ts";
import type { GroupMembers } from "../src/security/audience.ts";

const OPERATOR = "+15550100001";
const PARTNER = "+15550100002";
const HOUSEMATE = "+15550100003";
const FRIEND = "+15550100004";
const HOUSE = "any;+;house";
const MIXED = "any;+;mixed";

const SUMMARY = "Bins go out on Tuesday.";
const DETAILS = "Clause 14: the spare key is under the third brick.";

const members: Record<string, string[]> = {
  [HOUSE]: [OPERATOR, PARTNER, HOUSEMATE],
  [MIXED]: [OPERATOR, PARTNER, FRIEND],
};
const groupMembers: GroupMembers = (guid) => members[guid] ?? [];

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "prompt-sections-"));
});
beforeEach(() => {
  writeFileSync(join(dir, "HOUSE.md"), SUMMARY);
  writeFileSync(join(dir, "HOUSE-full.md"), DETAILS);
});
afterAll(() => {
  setGroupMembers(null);
  rmSync(dir, { recursive: true, force: true });
});

const HOUSEHOLD = {
  audiences: { household: [OPERATOR, "partner@example.com", HOUSEMATE] },
  prompt_sections: [
    { title: "House", file: "HOUSE.md", audience: ["household"], reference: "HOUSE-full.md" },
  ],
};

function configOf(extra: Record<string, unknown> = HOUSEHOLD): Config {
  const config = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    security: { operator_handles: [OPERATOR], contact_tier: "operator", open_dm_allowlist: true },
    contacts: [{ name: "Sam", handles: [PARTNER, "partner@example.com"] }],
    ...extra,
  });
  config.paths.data_dir = dir;
  checkPromptSections(config);
  return config;
}

function promptFor(
  sessionKey: string,
  config = configOf(),
  input: Partial<Parameters<typeof buildRunSystemPrompt>[0]> = {},
): string {
  return buildRunSystemPrompt(
    {
      sessionKey,
      senderLabel: "scheduler",
      senderHandle: null,
      sandboxPath: "/tmp/unused",
      subjectText: "",
      ...input,
    },
    config,
    { personaDir: dir, groupMembers },
  );
}
const dm = (handle: string) => `imessage:dm:${handle}`;
const group = (guid: string) => `imessage:group:${guid}`;
const told = (prompt: string) => prompt.includes(`# House\n\n${SUMMARY}`);

describe("who a section reaches", () => {
  test("the people on its list, however the turn was started", () => {
    for (const handle of [OPERATOR, PARTNER, HOUSEMATE]) {
      expect([handle, told(promptFor(dm(handle)))]).toEqual([handle, true]);
      const byMessage = { senderLabel: "Someone", senderHandle: handle };
      expect(told(promptFor(dm(handle), configOf(), byMessage))).toBe(true);
    }
    expect(told(promptFor(`${dm(HOUSEMATE)}#task:t1`))).toBe(true);
    expect(told(promptFor(`sms:dm:${HOUSEMATE}`))).toBe(true);
    // Listed by an address, written to from the number, and the other way round.
    expect(told(promptFor(dm("partner@example.com")))).toBe(true);
  });

  test("nobody else, even when someone listed started the turn", () => {
    expect(told(promptFor(dm(FRIEND)))).toBe(false);
    const asOperator = { senderLabel: "Operator", senderHandle: OPERATOR };
    expect(told(promptFor(dm(FRIEND), configOf(), asOperator))).toBe(false);
    expect(told(promptFor(group(MIXED), configOf(), asOperator))).toBe(false);
  });

  test("a group only when everyone in it is on the list", () => {
    expect(told(promptFor(group(HOUSE)))).toBe(true);
    expect(told(promptFor(group(MIXED)))).toBe(false);
    members[HOUSE]!.push(FRIEND);
    try {
      expect(told(promptFor(group(HOUSE)))).toBe(false);
    } finally {
      members[HOUSE]!.pop();
    }
  });

  test("not a group whose members cannot be read, or came back empty", () => {
    const build = (read?: GroupMembers) =>
      buildRunSystemPrompt(
        {
          sessionKey: group(HOUSE),
          senderLabel: "x",
          senderHandle: null,
          sandboxPath: "/tmp/unused",
          subjectText: "",
        },
        configOf(),
        { personaDir: dir, ...(read ? { groupMembers: read } : {}) },
      );
    expect(told(build(groupMembers))).toBe(true);
    expect(told(build(() => []))).toBe(false);
    expect(told(build(() => null))).toBe(false);
    expect(
      told(
        build(() => {
          throw new Error("database is locked");
        }),
      ),
    ).toBe(false);
    setGroupMembers(null);
    expect(told(build())).toBe(false);
    setGroupMembers(groupMembers);
    expect(told(build())).toBe(true);
    setGroupMembers(null);
  });

  test("a group that is listed itself, whoever is in it", () => {
    const config = configOf({
      prompt_sections: [{ title: "House", file: "HOUSE.md", audience: [MIXED] }],
    });
    expect(told(promptFor(group(MIXED), config))).toBe(true);
    expect(told(promptFor(group(HOUSE), config))).toBe(false);
  });

  test("the mirror only by its own word", () => {
    expect(told(promptFor("mirror:one"))).toBe(false);
    const config = configOf({
      prompt_sections: [{ title: "House", file: "HOUSE.md", audience: ["mirror"] }],
    });
    expect(told(promptFor("mirror:one", config))).toBe(true);
    expect(told(promptFor(dm(OPERATOR), config))).toBe(false);
  });

  test("never a guest, by the caller's word or by the session's own", () => {
    const everyone = {
      prompt_sections: [{ title: "House", file: "HOUSE.md", audience: ["everyone", FRIEND] }],
    };
    expect(told(promptFor(dm(FRIEND), configOf(everyone)))).toBe(true);
    for (const loadout of ["guest", "allowlisted"] as const) {
      const guest = { tier: "vouched" as const, loadout, campaignContextPath: null };
      expect(told(promptFor(dm(FRIEND), configOf(everyone), { guest }))).toBe(false);
    }
    const guests = configOf({
      ...everyone,
      security: { operator_handles: [OPERATOR] },
      allowlist: { dm: [OPERATOR], groups: [] },
      guest_access: { enabled: true, vouch_group_members: true },
    });
    getGuestStore(guests.paths.data_dir);
    expect(told(promptFor(dm(FRIEND), guests))).toBe(false);
    expect(told(promptFor(dm(OPERATOR), guests))).toBe(true);
    // And where the prompt is put together, whatever it was handed.
    const direct = (guestTier: "vouched" | null) =>
      buildSystemPrompt({
        senderLabel: "x",
        senderHandle: null,
        isGroup: false,
        sandboxPath: "/tmp/unused",
        subjectText: "",
        guestTier,
        audienceSections: [`# House\n\n${SUMMARY}`],
      });
    expect(told(direct(null))).toBe(true);
    expect(told(direct("vouched"))).toBe(false);
  });

  test("nobody when it names no audience, and no session of another kind", () => {
    const nobody = configOf({ prompt_sections: [{ title: "House", file: "HOUSE.md" }] });
    expect(told(promptFor(dm(OPERATOR), nobody))).toBe(false);
    const everyone = configOf({
      prompt_sections: [{ title: "House", file: "HOUSE.md", audience: ["everyone"] }],
    });
    expect(told(promptFor("agent:abc", everyone))).toBe(false);
    expect(told(promptFor(group(MIXED), everyone))).toBe(true);
  });

  test("a config that says nothing keeps the home notes to the operator", () => {
    writeFileSync(join(dir, "HOME.md"), SUMMARY);
    const home = (key: string) => promptFor(key, configOf({})).includes(`# Home\n\n${SUMMARY}`);
    expect(home(dm(OPERATOR))).toBe(true);
    for (const key of [dm(PARTNER), group(HOUSE), "mirror:one"]) expect(home(key)).toBe(false);
  });
});

describe("the longer file behind a section", () => {
  const tools = (sessionKey: string, extra: Record<string, unknown> = {}) =>
    promptSectionTools(
      {
        sessionKey,
        config: configOf(),
        guestTier: null,
        chatDb: {
          query: () => ({ all: (g: string) => groupMembers(g)!.map((handle) => ({ handle })) }),
        },
        ...extra,
      } as never,
      { personaDir: dir },
    );

  test("is pointed at and opened only where the section is", async () => {
    for (const key of [dm(PARTNER), group(HOUSE)]) {
      expect(promptFor(key)).toContain('`read_section_details(section)` with section "House"');
      expect(promptFor(key)).not.toContain(DETAILS);
      const [tool] = tools(key);
      const answer = await tool!.handler({ section: "house" });
      expect(answer.content).toEqual([{ type: "text", text: DETAILS }]);
    }
    for (const key of [dm(FRIEND), group(MIXED), "mirror:one"]) {
      expect(promptFor(key)).not.toContain("read_section_details");
      expect(tools(key)).toEqual([]);
    }
    expect(tools(dm(PARTNER), { guestTier: "vouched" })).toEqual([]);
  });

  test("closes to a group the moment someone else joins", async () => {
    const [tool] = tools(group(HOUSE));
    members[HOUSE]!.push(FRIEND);
    try {
      const answer = await tool!.handler({ section: "House" });
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer)).not.toContain("brick");
    } finally {
      members[HOUSE]!.pop();
    }
  });

  test("is not mentioned when it is not there", () => {
    rmSync(join(dir, "HOUSE-full.md"));
    expect(told(promptFor(dm(OPERATOR)))).toBe(true);
    expect(promptFor(dm(OPERATOR))).not.toContain("read_section_details");
    expect(tools(dm(OPERATOR))).toEqual([]);
  });
});

describe("a conversation notices a change to its own sections", () => {
  const print = (key: string, config = configOf()) =>
    promptFingerprint(key, config, { personaDir: dir, groupMembers });

  test("an edit, or being taken off the list, and nobody else's", () => {
    const before = print(dm(PARTNER));
    expect(print(dm(PARTNER))).toBe(before);
    expect(before).not.toBe(personaFingerprint());
    expect(print(dm(FRIEND))).toBe(personaFingerprint());

    writeFileSync(join(dir, "HOUSE.md"), "Bins go out on Wednesday, not Tuesday.");
    expect(print(dm(PARTNER))).not.toBe(before);
    expect(print(dm(FRIEND))).toBe(personaFingerprint());

    const without = configOf({ ...HOUSEHOLD, audiences: { household: [OPERATOR] } });
    expect(print(dm(PARTNER), without)).toBe(personaFingerprint());
  });
});

describe("what may be written in the config", () => {
  test("an entry is a word, a handle, a group or an audience's name", () => {
    const kind = (e: string) => parseAudienceEntry(e)?.kind ?? null;
    expect(kind("operator")).toBe("word");
    expect(kind(" +1 (555) 010-0001 ")).toBe("handle");
    expect(kind("sam@example.com")).toBe("handle");
    expect(kind(HOUSE)).toBe("group");
    expect(kind("household")).toBe("name");
    // A person's name and a number with no country code match no handle.
    for (const e of ["Sam One", "Sam", "5550100001", "", "../HOME.md"])
      expect([e, kind(e)]).toEqual([e, null]);
  });

  const refused = (extra: Record<string, unknown>) => () => configOf(extra);
  const section = { title: "House", file: "HOUSE.md", audience: ["household"] };

  test("a list or a file that could not work is refused as the config loads", () => {
    expect(refused({ prompt_sections: [section] })).toThrow('no audience named "household"');
    expect(refused({ audiences: { household: ["Sam One"] } })).toThrow("country code");
    expect(refused({ audiences: { all: ["household"] } })).toThrow("country code");
    expect(refused({ audiences: { everyone: [FRIEND] } })).toThrow("that word is taken");
    for (const file of ["../secrets.md", "people/sam.md", "/etc/x.md", "HOUSE.txt"])
      expect(refused({ ...HOUSEHOLD, prompt_sections: [{ ...section, file }] })).toThrow();
    expect(refused({ ...HOUSEHOLD, prompt_sections: [{ ...section, audiance: [] }] })).toThrow();
    expect(
      refused({ ...HOUSEHOLD, prompt_sections: [section, { ...section, title: "house" }] }),
    ).toThrow("two sections");
  });

  test("loading a config file runs that check, and so does saving one", () => {
    const path = join(dir, "config.toml");
    const example = readFileSync(join(import.meta.dir, "..", "config.example.toml"), "utf8");
    writeFileSync(
      path,
      example.replaceAll('audience = ["operator"]', 'audience = ["nobody-here"]'),
    );
    expect(() => loadConfig(path)).toThrow('no audience named "nobody-here"');
    const saving = readFileSync(
      join(import.meta.dir, "..", "dashboard/server/services/configIO.ts"),
      "utf8",
    );
    expect(saving).toContain("checkPromptSections(ConfigSchema.parse(merged));");
  });

  test("the daemon says who is in a group", () => {
    const main = readFileSync(join(import.meta.dir, "..", "src/main.ts"), "utf8");
    expect(main).toContain(
      "setGroupMembers((chatGuid) => getGroupParticipants(chatDb, chatGuid));",
    );
  });
});
