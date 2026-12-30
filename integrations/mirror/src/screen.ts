/**
 * Looking at the glass: the screen's own report of what it drew, a picture of
 * it, and a try-out drawn where nobody sees it. Plain token-authenticated
 * requests to the same port the bridge uses, so a tool call can ask and wait.
 */
import type { Config } from "../../../src/config/config.ts";
import { mirrorConfig } from "../config.ts";
import { BLOCK_LIMITS, countWords } from "./blocks.ts";
import type { MirrorContent } from "./protocol.ts";

export type ScreenItem = {
  id: string;
  component: string;
  status: "shown" | "shrunk" | "waiting" | "cut" | "not_drawn";
  reason?: string;
  rows?: { total: number; missing: number };
  shrunk?: string;
  touches?: string[];
  box?: [number, number, number, number];
};

export type ScreenReport = {
  revision: number;
  page: string;
  width: number;
  height: number;
  conversation: boolean;
  items: ScreenItem[];
};

/** Past the outbox drain, the entry fade and the layout's own fitting. */
export const REPORT_WAIT_MS = 6_000;

export type Looked = { ok: true; report: ScreenReport } | { ok: false; why: string };

async function ask(config: Config, path: string, init: RequestInit, timeoutMs: number) {
  const { host, port, token } = mirrorConfig(config);
  const response = await fetch(`http://${host}:${port}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404)
    throw new Error("the mirror's software cannot report or take pictures yet");
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `the mirror answered ${response.status}`);
  }
  return response;
}

function why(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|abort|connect|refused|unreachable/i.test(message)
    ? "the mirror did not answer"
    : message.slice(0, 200);
}

/** The screen's report once it has drawn `since`, or why there is none. */
export async function screenReport(
  config: Config,
  since: number,
  waitMs = REPORT_WAIT_MS,
): Promise<Looked> {
  try {
    const response = await ask(config, `/layout?since=${since}&wait=${waitMs}`, {}, waitMs + 4_000);
    const body = (await response.json()) as { screens?: number; report?: ScreenReport | null };
    if (body.report) return { ok: true, report: body.report };
    return {
      ok: false,
      why:
        body.screens === 0
          ? "the mirror's screen is not connected"
          : "the screen has not drawn it yet",
    };
  } catch (err) {
    return { ok: false, why: why(err) };
  }
}

export async function screenPicture(config: Config): Promise<string> {
  const response = await ask(config, "/screen.png", {}, 12_000);
  return Buffer.from(await response.arrayBuffer()).toString("base64");
}

export async function screenPreview(
  config: Config,
  content: MirrorContent,
): Promise<{ report: ScreenReport; png: string }> {
  const response = await ask(
    config,
    "/preview",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    },
    40_000,
  );
  return (await response.json()) as { report: ScreenReport; png: string };
}

function line(item: ScreenItem): string {
  const head = `${item.id} (${item.component})`;
  const touches = item.touches?.length ? `; overlaps ${item.touches.join(", ")}` : "";
  switch (item.status) {
    case "shown":
      return `${head}: shown whole${touches}`;
    case "shrunk":
      return `${head}: SHRUNK, nothing missing: ${item.shrunk ?? "drawn smaller"}${touches}`;
    case "waiting":
      return item.reason?.startsWith("gone")
        ? `${head}: GONE from the glass: ${item.reason.replace(/^gone:\s*/, "")}`
        : `${head}: WAITING, not on the glass: ${item.reason ?? "held back"}`;
    case "cut":
      return `${head}: CUT: ${item.reason ?? "part of it is missing"}${item.shrunk ? ` (${item.shrunk})` : ""}${touches}`;
    default:
      return `${head}: NOT DRAWN: ${item.reason ?? "nothing appeared"}`;
  }
}

/**
 * The report as sentences. `focus` is the item just sent: it goes first, and
 * what to do about it is said outright.
 */
export function describeReport(report: ScreenReport, focus?: string, tryOut = false): string {
  const mine = report.items.find((item) => item.id === focus);
  const others = report.items.filter((item) => item !== mine);
  const out = [
    `${tryOut ? "IN THE TRY-OUT (nobody has seen it)" : "ON THE GLASS NOW"}${report.conversation ? ", with the conversation strip open" : ""}:`,
  ];
  if (mine) out.push(line(mine));
  else if (focus) out.push(`${focus}: WAITING, not on the glass: the screen does not list it`);
  if (others.length)
    out.push(mine || focus ? "Also up:" : "", ...others.map((item) => `  ${line(item)}`));
  if (!mine && !focus && !others.length) out.push("nothing");
  if (focus && mine?.status !== "shown") {
    out.push(
      mine?.status === "waiting" && /^waiting (its turn|behind)/.test(mine.reason ?? "")
        ? "Nobody has seen it yet: say it will come up, not that it is up."
        : mine?.status === "shrunk"
          ? "It is all there but smaller than designed: look at the picture before saying so."
          : "Do NOT say it is up. Fix it (less on it, fewer words, draw it) and send it again, or say plainly what is missing.",
    );
  }
  return out.filter(Boolean).join("\n");
}

/** Where an item is, in words a person would use. */
export function whereItIs(report: ScreenReport, id: string): string {
  const item = report.items.find((entry) => entry.id === id);
  if (!item?.box) return `${id} is not on the glass${item?.reason ? `: ${item.reason}` : ""}.`;
  const [x, y, w, h] = item.box;
  const middle = (y + h / 2) / report.height;
  const third = middle < 0.34 ? "top" : middle < 0.67 ? "middle" : "bottom";
  const share = w / report.width;
  const wide = share > 0.75 ? "full width" : share > 0.4 ? "half width" : "a third wide";
  const side = share > 0.75 ? "" : x + w / 2 < report.width / 2 ? ", left" : ", right";
  return `${id} is in the ${third} third${side}, ${wide}, ${Math.round((h / report.height) * 100)}% of the height.`;
}

/** A nudge when a drawn widget is mostly writing. */
export function wordNote(component: string, props: unknown): string {
  if (component !== "blocks") return "";
  const words = countWords(props);
  return words > BLOCK_LIMITS.aimWords
    ? `\n${words} words on it; aim for ${BLOCK_LIMITS.aimWords} or fewer. What could be drawn instead?`
    : "";
}
