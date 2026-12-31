import type { z } from "zod";
import type { ToolContext } from "../../../src/mcp/context.ts";
import { isSubagentSession } from "../../../src/sessions/key.ts";
import { readTurn } from "../../../src/sessions/turn-origin.ts";
import { mirrorConfig } from "../config.ts";
import { type RenderInput, toContentInput } from "../src/content-input.ts";
import { describeReport, screenReport } from "../src/screen.ts";
import { isAsked } from "../src/states.ts";
import { MirrorStore } from "../src/store.ts";

/** The tools of one conversation, and what they all work with. */
export function mirrorKit(ctx: ToolContext) {
  const withStore = <T>(fn: (store: MirrorStore) => T): T => {
    const store = new MirrorStore(ctx.dataDir);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };

  /** Nobody is waiting for this: a schedule fired, or a helper is working. */
  const onMyOwn = (): boolean =>
    isSubagentSession(ctx.sessionKey) || Boolean(readTurn(ctx.dataDir, ctx.sessionKey)?.cronJob);

  const put = (given: z.infer<typeof RenderInput> & { id: string }, reason: string) =>
    withStore((store) => {
      // "ed:" is how the editor marks what nobody asked for. An answer that
      // borrows it would wait its turn behind the news, so it gets its own name.
      const borrowed =
        given.id.startsWith("ed:") &&
        given.intent !== "ambient" &&
        !onMyOwn() &&
        !store.getContent(given.id);
      const args = borrowed ? { ...given, id: `answer:${given.id.slice(3)}`.slice(0, 80) } : given;
      const existing = store.getContent(args.id);
      const content = store.upsertContent(
        toContentInput(args, mirrorConfig(ctx.config).default_ttl_seconds, {
          existing,
          onMyOwn: onMyOwn(),
        }),
        reason,
      );
      // Writing over a passive thing leaves it passive; say so, in case it was
      // meant to answer somebody.
      const stayedPassive = !args.intent && existing && !isAsked(content) && !onMyOwn();
      return {
        content,
        note: borrowed
          ? `\nIt is up as ${content.id}: names starting with "ed:" are the mirror editor's.`
          : stayedPassive
            ? `\n${content.id} is one of the passive things and was updated where it is. If this answers a question, send it under its own id.`
            : "",
      };
    });

  /** What the screen says it drew, to follow "queued ..." in an answer. */
  const seen = async (revision: number, focus?: string): Promise<string> => {
    const looked = await screenReport(ctx.config, revision);
    return looked.ok
      ? describeReport(looked.report, focus)
      : `NOT CHECKED: ${looked.why}. It is queued, not confirmed: do not say it is up.`;
  };

  return { ctx, withStore, onMyOwn, put, seen };
}

export type MirrorKit = ReturnType<typeof mirrorKit>;

export function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function err(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
