import { join } from "node:path";
import { z } from "zod";
import { getGroupParticipants, latestMessageInGuids } from "../../../src/imessage/participants.ts";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolResult } from "../../../src/mcp/tools/types.ts";
import {
  chatIdFromKey,
  isGroupSession,
  isSmsSession,
  normalizeHandle,
} from "../../../src/sessions/key.ts";
import { smsChatGuidFor } from "../../../src/sms/session.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { isConfigured, printerConfig } from "../config.ts";
import { PrinterAccess } from "../src/access.ts";
import { type Decision, findDecision, isSmsChat, smsRecord } from "../src/approval.ts";
import { approverIn } from "../src/ask.ts";
import { selfApprover } from "../src/gate.ts";
import type { PrinterState, Tray } from "../src/report.ts";
import { approverName, approvers } from "../src/settings.ts";
import { type Approval, type Job, PrinterStore, type WorkFilament } from "../src/store.ts";
import { allTrays } from "../src/watches.ts";
import { LAPSE_MS, describeWorklog, workFor } from "../src/worklog.ts";

export const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: body }],
  isError,
});
export const image = (png: Buffer, mime = "image/png") => ({
  type: "image" as const,
  data: png.toString("base64"),
  mimeType: mime,
});

export const FilamentInput = z.object({
  tray: z
    .number()
    .int()
    .optional()
    .describe(
      "Use exactly what is loaded in this AMS tray: 1-4 for AMS 1 slots 1-4 (5-8 for a second AMS). Overrides type/color.",
    ),
  type: z.string().optional().describe('Material, e.g. "PLA", "PETG", "TPU". Default PLA.'),
  color: z.string().optional().describe('Hex color, e.g. "#C12E1F".'),
});

/** The tools of one conversation, and what they all work with. */
export function printerKit(ctx: ToolContext) {
  const cfg = printerConfig(ctx.config);
  const configured = isConfigured(cfg);
  const notReady = () =>
    text(
      "The printer is not set up on this machine ([printer] host, access_code and serial in config.toml).",
      true,
    );
  const access = () => new PrinterAccess(ctx.config, ctx.dataDir);
  const store = () => new PrinterStore(ctx.dataDir);
  const workDir = join(ctx.sandboxPath, "prints");
  const approverList = approvers(ctx.config);
  const approver = approverName(ctx.config);
  const isApproverSession =
    !isGroupSession(ctx.sessionKey) &&
    approverList.includes(normalizeHandle(chatIdFromKey(ctx.sessionKey)));

  const withStore = <T>(f: (s: PrinterStore) => T): T => {
    const s = store();
    try {
      return f(s);
    } finally {
      s.close();
    }
  };

  /** The text-message line's own record, opened for one read. Null where the line is off. */
  const withSms = <T>(f: (s: SmsStore | null) => T): T => {
    if (!ctx.config.sms?.enabled) return f(null);
    const s = new SmsStore(ctx.dataDir);
    try {
      return f(s);
    } finally {
      s.close();
    }
  };

  /** What the assistant is called, so "yes <name>" reads as the plain yes it is. */
  const names = ctx.config.identity?.names ?? [];

  /** An ask's answer, read from the record of the chat it went to. */
  const decisionOf = (ask: Approval, deciders: string[]): Decision | null =>
    isSmsChat(ask.chatGuid)
      ? withSms((s) =>
          findDecision(ctx.chatDb, ask, deciders, { sms: s ? smsRecord(s) : null, names }),
        )
      : findDecision(ctx.chatDb, ask, deciders, { names });

  /** The approver who is in this conversation (ask.ts), from each line's own record of it. */
  const approverHere = (): string | null =>
    approverIn(ctx.sessionKey, approverList, {
      imessageGroup: (guid) => getGroupParticipants(ctx.chatDb, guid),
      smsGroup: (id) => withSms((s) => s?.groupInfo(id)?.participants ?? []),
    });

  /** This conversation's chat: where a print made or brought here is said to live. */
  const chatHere = (): string =>
    isSmsSession(ctx.sessionKey)
      ? smsChatGuidFor(chatIdFromKey(ctx.sessionKey))
      : (latestMessageInGuids(ctx.chatDb, ctx.chatGuids)?.chatGuid ?? ctx.chatGuids[0] ?? "");

  const trayById = async (oneBased: number) => {
    const snap = await access().snapshot();
    const t = allTrays(snap.state).find((x) => x.trayId === oneBased - 1);
    return { snap, tray: t };
  };

  /** A sub-agent slices for the conversation that sent it; that conversation files the work. */
  const isHelper = ctx.sessionKey.startsWith("agent:");

  /** The handle that approves this job itself, or null: see gate.selfApprover. */
  const selfOf = (job: Job | null): string | null =>
    job ? withStore((s) => selfApprover(job, (h) => s.approvesOwnPrints(h))) : null;

  /** The shared work log as this conversation reads it; `printer` null when the printer cannot be read. */
  const worklogText = (printer: PrinterState | null): string =>
    withStore((s) => {
      const now = Date.now();
      const works = s.recentWork(now - LAPSE_MS);
      // The job on the printer is named even when its entry is older than the log shows.
      const filed = s.jobsOfWork(works.map((w) => w.id));
      const jobs = [...filed, ...s.printingJobs().filter((j) => !filed.some((f) => f.id === j.id))];
      return describeWorklog({
        works,
        jobs,
        trays: printer ? allTrays(printer) : null,
        now,
        session: ctx.sessionKey,
        changes: s.amsChanges(now - 72 * 3600_000),
        printer,
        outside: s.outsidePrints(now - 24 * 3600_000),
      });
    });

  /** The entry a slice or a job in this conversation is filed under, or why there is none. */
  const filedUnder = (workId: number | undefined) =>
    withStore((s) => {
      const now = Date.now();
      const works = s.recentWork(now - LAPSE_MS);
      const named = workId !== undefined ? s.work(workId) : null;
      const all = named && !works.some((w) => w.id === named.id) ? [...works, named] : works;
      return workFor({
        works: all,
        jobs: s.jobsOfWork(all.map((w) => w.id)),
        session: ctx.sessionKey,
        workId,
        now,
      });
    });

  const printerNow = async (): Promise<PrinterState | null> =>
    configured
      ? access()
          .snapshot()
          .then((snap) => snap.state)
          .catch(() => null)
      : null;

  /** The colors a piece of work is filed with: a tray number means what that tray holds now. */
  const filedFilaments = (
    given: Array<{ tray?: number; type?: string; color?: string }>,
    trays: Tray[] | null,
  ): { list: WorkFilament[] } | { error: string } => {
    const list: WorkFilament[] = [];
    for (const f of given) {
      if (f.tray !== undefined) {
        const tray = trays?.find((t) => t.trayId === f.tray! - 1);
        if (!trays)
          return {
            error:
              "Cannot read the AMS to look that tray up; give the material and hex color instead.",
          };
        if (!tray?.loaded) return { error: `Tray ${f.tray} is empty.` };
        list.push({ type: tray.type, color: tray.color });
      } else {
        const color = (f.color ?? "").trim().toUpperCase();
        if (!/^#[0-9A-F]{6}$/.test(color))
          return { error: 'Give each color as a hex value, e.g. "#C12E1F", or a tray number.' };
        list.push({ type: (f.type ?? "PLA").trim() || "PLA", color });
      }
    }
    return { list };
  };

  /** One person from a saved name or a number, for print_approvers. */
  const personNamed = (who: string): { handle: string; name: string } | { error: string } => {
    const asked = who.trim();
    if (!asked) return { error: "Say who (their saved name, or their number)." };
    if (/^[+\d]/.test(asked) || asked.includes("@")) {
      const handle = normalizeHandle(ctx.contacts.canon(asked));
      return { handle, name: ctx.contacts.displayName(handle) ?? "" };
    }
    const cards = ctx.contacts.peopleNamed(asked);
    if (cards.length === 0)
      return { error: `Nobody is saved as "${asked}". Give their number instead.` };
    if (cards.length > 1)
      return {
        error: `"${asked}" is more than one person: ${cards.map((c) => `${c.name} (${c.handles.join(", ")})`).join("; ")}. Say which, by number.`,
      };
    const card = cards[0]!;
    return { handle: normalizeHandle(ctx.contacts.canon(card.handles[0]!)), name: card.name };
  };

  return {
    ctx,
    cfg,
    configured,
    notReady,
    access,
    workDir,
    approverList,
    approver,
    isApproverSession,
    withStore,
    decisionOf,
    approverHere,
    chatHere,
    trayById,
    isHelper,
    selfOf,
    worklogText,
    filedUnder,
    printerNow,
    filedFilaments,
    personNamed,
  };
}

export type PrinterKit = ReturnType<typeof printerKit>;
