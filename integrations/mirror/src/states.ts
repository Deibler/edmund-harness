/**
 * The mirror has two states. PASSIVE: nobody has used it, and things take quiet
 * turns. ASKED: somebody wants one thing, it takes the glass, and then it fades
 * back by itself.
 *
 * Which one an item is comes from fields it already has (agreed with the screen,
 * which keeps the same rule): short-lived or full-page means asked; a widget
 * that stays means passive. The SCREEN counts how long an asked thing stays,
 * from the end of talking. The expiry set here is only a safety net, so it is
 * long on purpose.
 */
import type { MirrorContent } from "./protocol.ts";

export const ASKED_CAP_SECONDS = 3_600;
export const IN_USE_CAP_SECONDS = 86_400;

type Placed = Pick<MirrorContent, "component" | "presentation" | "lifespan">;

/**
 * `system:` items are the mirror's own notes (the clock, who is working in the
 * background, a scheduled job's words): short-lived or not, nobody asked. Nor
 * did anybody ask for an `ed:` widget, which is the mirror editor's.
 */
export function isAsked(
  content: Pick<Placed, "presentation" | "lifespan"> & { id?: string },
): boolean {
  if (content.id?.startsWith("system:")) return false;
  if (content.id?.startsWith("ed:")) return content.presentation !== "widget";
  return content.lifespan === "ephemeral" || content.presentation !== "widget";
}

/** Somebody is using it, so it stays until it is over. */
export function inUse(content: Pick<Placed, "component" | "presentation">): boolean {
  return (
    content.presentation !== "widget" ||
    ["timer", "recipe", "progress", "now_playing"].includes(content.component)
  );
}

/**
 * What "that's all" leaves up, spoken or through the tool: a timer still
 * counting, and a recipe or other thing being followed. A list or a quick fact
 * goes, full page or not.
 */
export function staysWhenClosed(
  content: Pick<MirrorContent, "component" | "props">,
  now: number,
): boolean {
  if (content.component === "timer") {
    const ends = (content.props as { endsAtMs?: unknown }).endsAtMs;
    return typeof ends === "number" && ends > now;
  }
  return ["recipe", "progress", "now_playing"].includes(content.component);
}

/**
 * Spoken closers that mean "take that off", as well as "we are done talking".
 * "Thanks" and "bye" are not here: the answer then just runs its stay.
 */
export function clearsTheGlass(transcript: string): boolean {
  return /\b(?:that(?: is| ?'?s|'?ll be| will be|’s|’ll be) (?:all|it|everything)|never ?mind)\b/i.test(
    transcript,
  );
}

/**
 * The two requests acted on here at once, without waiting for the model. The
 * whole sentence has to be the request: "go back to Tuesday's recipe" is a
 * question for the model.
 */
export function spokenMirrorCommand(transcript: string): "keep_up" | "go_back" | null {
  const said = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(?:ok|okay|alright|all right|and|please)\s+/, "")
    .replace(/\s+(?:please\s+)?(?:edmunds|edmonds|edmont|edmund|edmond|edman|admund)$/, "")
    .replace(/\s+please$/, "")
    .replace(/^(?:(?:can|could|would) you )(?:please )?/, "");
  if (said === "go back") return "go_back";
  return /^(?:keep|leave|hold) (?:that|this|it) (?:up|there|on(?: (?:the )?(?:screen|mirror|glass))?)(?: (?:for )?a (?:bit|while|minute|second))?$/.test(
    said,
  )
    ? "keep_up"
    : null;
}
