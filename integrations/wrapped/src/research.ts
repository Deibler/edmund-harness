import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { isGroupSession } from "../../../src/sessions/key.ts";
import { easternDate } from "../../../src/util/clock.ts";
import { type Year, safeExcerpt } from "./story.ts";
import { yearTools } from "./year-tools.ts";

function archive(data: Year) {
  const group = isGroupSession(data.sessionKey);
  return data.lines
    .filter((m) => m.at <= data.until && (!group || !m.fromMe))
    .map((m) => ({
      id: m.id,
      day: easternDate(new Date(m.at)),
      text: safeExcerpt(m.text),
      reply: m.fromMe,
    }))
    .filter((m) => m.text && m.day.startsWith(`${data.year}-`));
}
export function originals(data: Year, ids?: Set<number>) {
  return archive(data)
    .filter((m) => !m.reply && (!ids || ids.has(m.id)))
    .map(({ id, day, text }) => ({ id, day, text }));
}

const request = z.strictObject({
  name: z.enum(["read_exchange", "search_year", "read_notes"]),
  args: z.unknown(),
});
const pageSize = 10000;
function page(text: string, offset = 0) {
  if (offset >= text.length && offset > 0) throw Error("Invalid offset");
  return {
    text: text.slice(offset, offset + pageSize),
    next: offset + pageSize < text.length ? offset + pageSize : null,
  };
}

export function yearArchive(data: Year, progress: (stage: string) => void) {
  const rows = archive(data);
  const evidence = rows.filter((m) => !m.reply);
  const notes = [data.notes, ...data.projects].map(safeExcerpt).filter(Boolean);
  const counts = {
    messages: evidence.length,
    days: new Set(evidence.map((m) => m.day)).size,
    searches: 0,
    exchanges: 0,
    notes: 0,
  };
  const opened = new Set<number>();
  let followup = false;
  const hits = new Set<number>();
  const followed = new Set<number>();
  function call(input: unknown) {
    const { name, args } = request.parse(input);
    switch (name) {
      case "search_year": {
        const { phrases, from, to, offset = 0 } = yearTools.search_year.inputSchema.parse(args);
        const terms = phrases.map((t) => t.toLowerCase());
        const matches = evidence.filter(
          ({ day, text }) =>
            (!from || day >= from) &&
            (!to || day <= to) &&
            (!terms.length || terms.some((t) => text.toLowerCase().includes(t))),
        );
        const results = matches.slice(offset, offset + 20).map(({ id, day, text }) => {
          if (terms.length) hits.add(id);
          const start = !terms.length
            ? 0
            : Math.max(
                0,
                Math.min(...terms.map((t) => text.toLowerCase().indexOf(t)).filter((i) => i >= 0)) -
                  130,
              );
          return { id, day, excerpt: text.slice(start, start + 360) };
        });
        counts.searches++;
        progress(
          `Searching across ${counts.days} days · ${counts.searches} search calls · ${matches.length} matches`,
        );
        return {
          results,
          total: matches.length,
          next: offset + results.length < matches.length ? offset + results.length : null,
        };
      }
      case "read_exchange": {
        const { id, radius = 5, offset } = yearTools.read_exchange.inputSchema.parse(args);
        const i = rows.findIndex((m) => m.id === id && !m.reply);
        if (i < 0) throw Error("Unknown message");
        const turns = rows.slice(Math.max(0, i - radius), i + radius + 1);
        const result = page(
          turns
            .map((m) => JSON.stringify([m.reply ? "reply only" : m.id, m.day, m.text]))
            .join("\n"),
          offset,
        );
        opened.add(id);
        if (hits.has(id) && result.text.includes(`[${id},"`)) followed.add(id);
        counts.exchanges = opened.size;
        progress(
          `Reopening conversations · ${opened.size} distinct moments · ${counts.searches} search calls`,
        );
        return result;
      }
      case "read_notes": {
        const { phrase, offset } = yearTools.read_notes.inputSchema.parse(args);
        const result = page(
          notes.filter((n) => !phrase || n.toLowerCase().includes(phrase.toLowerCase())).join("\n"),
          offset,
        );
        counts.notes++;
        progress(`Checking memory and project leads · ${counts.notes} reads`);
        return result;
      }
    }
  }
  return {
    call,
    counts,
    hasNotes: !!notes.length,
    openedIds: () => [...opened],
    // Only report counts carry over. A second investigation still needs
    // fresh search hits and must open supporting evidence for itself.
    restoreCounts(prior: { opened: number[]; searches: number; notes: number }) {
      for (const id of prior.opened) opened.add(id);
      counts.exchanges = opened.size;
      counts.searches = prior.searches;
      counts.notes = prior.notes;
    },
    startFollowup() {
      hits.clear();
      followed.clear();
      followup = true;
    },
    inspected: (ids: number[]) => hits.size > 0 && ids.some((id) => opened.has(id)),
    studied: (ids: number[]) =>
      ids.some((id) => followed.has(id)) && (followup || !notes.length || counts.notes > 0),
  };
}

export async function withYearTools<T>(
  archive: ReturnType<typeof yearArchive>,
  run: (config: string) => Promise<T>,
) {
  // Keep the redacted transcript in the worker. No TCP listener or files of messages.
  const dir = mkdtempSync(join(tmpdir(), "year-"));
  const unix = join(dir, "r.sock");
  try {
    const server = Bun.serve({
      unix,
      maxRequestBodySize: 8192,
      async fetch(req) {
        try {
          return Response.json(archive.call(await req.json()));
        } catch {
          return new Response("Use a valid year tool, message id and page offset.", {
            status: 400,
          });
        }
      },
    });
    try {
      return await run(
        JSON.stringify({
          mcpServers: {
            year: {
              command: process.execPath,
              args: [join(import.meta.dir, "../scripts/year-tools.ts"), unix],
            },
          },
        }),
      );
    } finally {
      await server.stop(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
