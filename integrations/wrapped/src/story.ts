import { z } from "zod";
import { isGroupSession, isSmsSession } from "../../../src/sessions/key.ts";
import { easternDate } from "../../../src/util/clock.ts";
import { activityStats } from "./stats.ts";

export type Line = { id: number; at: number; text: string; fromMe: boolean };
export type Year = {
  sessionKey: string;
  audience: string;
  firstName?: string;
  year: number;
  until: number;
  lines: Line[];
  recentDays: number;
  notes: string;
  projects: string[];
};

// Only prose and evidence references are authored. Chapters, dates, numbers,
// navigation, illustrations and scripts belong to the application.
const line = (limit: number) => z.string().trim().min(1).max(limit);
const ref = z.number().int().positive();
const quote = z.object({ id: ref, text: line(110), caption: line(60) });
const observation = z.strictObject({
  title: line(54),
  body: line(430),
  ids: z.array(ref).min(2).max(14),
});
const takeaway = observation.extend({ turn: line(265) });
const Reflections = z.strictObject({
  insights: z.tuple([observation, observation]),
  unseen: takeaway,
  candid: takeaway,
  advice: takeaway,
});
export const chapterOrder = [
  "beginning",
  "interests",
  "project",
  "insights",
  "unseen",
  "candid",
  "advice",
  "letter",
  "numbers",
  "replay",
] as const;
export const Story = z.strictObject({
  name: line(20),
  greeting: line(16).nullable(),
  opening: quote.extend({ context: line(180) }),
  connection: z.strictObject({ title: line(54), thought: line(180) }),
  topics: z
    .array(
      z.object({
        icon: z.enum(["weather", "kitchen", "maker", "music", "book", "outdoors", "star"]),
        title: line(36),
        line: line(156),
        ids: z.array(ref).min(2).max(5),
      }),
    )
    .length(3),
  project: z.object({
    title: line(48),
    name: line(28),
    events: z.array(z.object({ id: ref, text: line(142), excerpt: line(78).nullable() })).length(4),
    meaning: line(220),
  }),
  reflections: Reflections,
  portrait: z.strictObject({
    line: z.string().trim().min(22).max(190),
    ids: z.array(ref).min(2).max(14),
  }),
  closing: quote.extend({
    returnId: ref,
    note: line(300),
    wish: line(185),
    refrain: line(86),
  }),
  invitation: line(175),
  preview: z.object({
    chapter: z.enum(["beginning", "interests", "project", "letter", "numbers", "replay"]),
    hook: line(36),
    description: line(136),
    alt: line(94),
  }),
});
export type Story = z.infer<typeof Story>;

export function directDays(lines: Line[]) {
  // Eastern midnight always falls on a UTC hour boundary. Collapse busy
  // hours before formatting dates for an entire year's roster.
  const hours = new Set<number>();
  for (const m of lines) if (!m.fromMe && m.text.trim()) hours.add(Math.floor(m.at / 3600000));
  return [...new Set([...hours].map((h) => easternDate(new Date(h * 3600000))))].sort();
}

export function references(story: Story) {
  const { insights, unseen, candid, advice } = story.reflections;
  return [
    story.opening.id,
    ...story.topics.flatMap((t) => t.ids),
    ...story.project.events.map((e) => e.id),
    story.closing.id,
    ...insights.flatMap((item) => item.ids),
    ...unseen.ids,
    ...candid.ids,
    ...advice.ids,
    ...story.portrait.ids,
  ];
}

const privateText =
  /https?:\/\/|\bwww\.|\S@\S|(?:\d[ ().+-]*){9}|\/Users\/|\b(?:password|api key|access token|routing number)\b/i;
export function safeExcerpt(text: string) {
  return text
    .split("\n")
    .filter((l) => !privateText.test(l))
    .join(" ")
    .trim();
}

export function validate(data: Year, input: unknown) {
  const parsed = Story.safeParse(input);
  if (!parsed.success)
    throw new Error(
      `Check the story fields ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  const story = parsed.data;
  const { insights, unseen, candid, advice } = story.reflections;
  const reflections = [...insights, unseen, candid, advice];
  if (!isGroupSession(data.sessionKey) && !/^[\p{L}\p{M}’' -]+$/u.test(story.name))
    throw new Error("Use their first name.");
  for (const text of [
    story.invitation,
    story.portrait.line,
    story.preview.hook,
    story.preview.description,
    story.preview.alt,
    story.name,
    story.greeting ?? "",
    story.opening.text,
    story.opening.caption,
    story.opening.context,
    story.connection.title,
    story.connection.thought,
    ...story.topics.flatMap((t) => [t.title, t.line]),
    story.project.name,
    story.project.title,
    story.project.meaning,
    ...story.project.events.flatMap((e) => [e.text, e.excerpt ?? ""]),
    ...reflections.flatMap((item) => [item.title, item.body]),
    unseen.turn,
    candid.turn,
    advice.turn,
    story.closing.text,
    story.closing.caption,
    story.closing.note,
    story.closing.wish,
    story.closing.refrain,
  ]) {
    if (
      privateText.test(text) ||
      /\b(?:powered by|artificial intelligence|AI|levelled up|leveled up|unlocked your|potential|percentile)\b/i.test(
        text,
      )
    ) {
      throw new Error("Remove identifying details or promotional language from the story.");
    }
  }
  const caption = [story.preview.hook, story.preview.description, story.preview.alt]
    .join(" ")
    .toLowerCase();
  if (
    [
      story.opening.text,
      story.closing.text,
      story.portrait.line,
      ...story.project.events.map((e) => e.excerpt ?? ""),
    ].some((q) => q.length >= 10 && caption.includes(q.toLowerCase())) ||
    /[<>\r\n]|(?:\d[ ().+-]*){7}/.test(caption)
  )
    throw new Error("Write a lock-screen safe preview without quotes or contact details.");
  const messages = data.lines.filter(
    (m) =>
      !m.fromMe &&
      m.at <= data.until &&
      m.text.trim() &&
      easternDate(new Date(m.at)).startsWith(`${data.year}-`),
  );
  const byId = new Map(messages.map((m) => [m.id, m]));
  const get = (id: number) => {
    const m = byId.get(id);
    if (!m) throw new Error(`Missing a message by the recipient in this year (#${id}).`);
    return m;
  };
  for (const q of [story.opening, story.closing]) {
    if (!get(q.id).text.includes(q.text) || !safeExcerpt(get(q.id).text).includes(q.text))
      throw new Error("A quote changed. Use their exact words.");
  }
  if (get(story.opening.id).at >= get(story.closing.id).at)
    throw new Error("Find a later closing moment.");
  if (new Set(story.topics.map((t) => t.title.toLowerCase())).size !== 3)
    throw new Error("Choose three different recurring topics.");
  for (const t of story.topics) {
    if (directDays(t.ids.map(get)).length < 2)
      throw new Error("Each recurring topic needs two days of evidence.");
  }
  const events = story.project.events.map((e) => get(e.id));
  for (const e of story.project.events) {
    if (
      e.excerpt &&
      (!get(e.id).text.includes(e.excerpt) || !safeExcerpt(get(e.id).text).includes(e.excerpt))
    )
      throw new Error("Use the exact words from that dated project message.");
  }
  if (!isGroupSession(data.sessionKey) && story.project.events.filter((e) => e.excerpt).length < 2)
    throw new Error("Include their actual words at two points in the project.");
  if (events.some((e, i) => i > 0 && e.at <= events[i - 1]!.at) || directDays(events).length < 3)
    throw new Error(
      "The project needs an early and a later moment, in order, across at least three days.",
    );
  const days = directDays(messages);
  const recalled = [
    story.opening.id,
    ...story.topics.flatMap((t) => t.ids),
    ...story.project.events.map((e) => e.id),
  ];
  if (
    !recalled.includes(story.closing.returnId) ||
    get(story.closing.returnId).at >= get(story.closing.id).at
  )
    throw new Error("Bring an earlier scene back in the letter and close on a later moment.");
  if (
    get(story.opening.id).at >= events.at(-1)!.at ||
    !recalled.some((id) => id !== story.opening.id && get(id).at < get(story.closing.id).at)
  )
    throw new Error("Find an early opening and an earlier memory beyond that opening.");
  if (references(story).some((id) => !safeExcerpt(get(id).text)))
    throw Error("Use only privacy-filtered evidence.");
  const portrait = story.portrait;
  if (directDays(portrait.ids.map(get)).length < 2)
    throw new Error("Ground the final line in independent observations on different dates.");
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const lastLine = normalize(portrait.line);
  if (
    !lastLine ||
    /^[“"]|[”"]$|[\r\n]/.test(portrait.line) ||
    [
      story.opening.text,
      story.closing.text,
      story.closing.note,
      story.closing.refrain,
      story.closing.wish,
      ...reflections.map((item) => item.body),
      advice.turn,
      candid.turn,
      unseen.turn,
      ...messages.map((m) => m.text),
    ].some((t) => normalize(t).includes(lastLine))
  )
    throw new Error(
      "Write a new final line in Edmund’s voice without quotation marks or attribution.",
    );
  for (const item of reflections) {
    const sources = item.ids.map(get);
    if (directDays(sources).length < 2 || sources.some((m) => !safeExcerpt(m.text)))
      throw new Error("Support each reflection with usable messages on two different dates.");
  }
  if (new Set(reflections.map((item) => item.body.toLowerCase())).size !== reflections.length)
    throw new Error("Write distinct reflections.");
  if (
    new Set(reflections.map((item) => item.title.toLowerCase())).size !== reflections.length ||
    /^(something no one else will tell you|advice for \d{4}|insights)[.!]?$/i.test(candid.title) ||
    /^advice for \d{4}[.!]?$/i.test(advice.title)
  )
    throw new Error(
      "Write a specific title for each reflection without repeating a chapter label.",
    );
  if (
    /^what you may not know about (?:yourself|yourselves)[.!?]?$/i.test(unseen.title) ||
    new Set([unseen.turn, candid.turn, advice.turn].map(normalize)).size !== 3
  )
    throw new Error("Use a distinct observation, candid note and invitation.");
  const through = easternDate(new Date(data.until));
  const stats = activityStats(messages, days, through);
  const greetingCount = story.greeting
    ? messages.filter(
        (m) => m.text.replace(/[.!?\s]+$/, "").toLowerCase() === story.greeting?.toLowerCase(),
      ).length
    : 0;
  if (story.greeting && greetingCount < 2)
    throw new Error("Use a repeated greeting, or leave it out.");
  const date = (id: number) => easternDate(new Date(get(id).at));
  const displayInsight = ({ title, body, ids }: (typeof insights)[number]) => {
    return { title, body, dates: [...new Set(ids.map(date))].sort() };
  };
  const { name, opening, project, closing, topics, greeting } = story;
  // Project only display fields. No handle, other candidates, paths, row ids or raw sources.
  return {
    name: isGroupSession(data.sessionKey) ? "Our group" : name,
    first: days[0]!,
    sms: isSmsSession(data.sessionKey),
    group: isGroupSession(data.sessionKey),
    year: data.year,
    days: days.length,
    stats,
    longest: stats.longest,
    messages: messages.length,
    greetingCount,
    greeting,
    months: Array.from(
      { length: 12 },
      (_, i) => days.filter((d) => Number(d.slice(5, 7)) === i + 1).length,
    ),
    opening: {
      date: date(opening.id),
      text: opening.text,
      caption: opening.caption,
      context: opening.context,
    },
    connection: story.connection,
    topics: topics.map(({ icon, title, line }) => ({ icon, title, line })),
    portrait: portrait.line,
    insights: insights.map(displayInsight),
    unseen: { title: unseen.title, body: unseen.body, turn: unseen.turn },
    candid: { title: candid.title, body: candid.body, turn: candid.turn },
    advice: { title: advice.title, body: advice.body, turn: advice.turn },
    project: {
      name: project.name,
      title: project.title,
      meaning: project.meaning,
      events: project.events.map((e) => ({ text: e.text, date: date(e.id), excerpt: e.excerpt })),
    },
    closing: {
      date: date(closing.id),
      text: closing.text,
      caption: closing.caption,
      note: closing.note,
      wish: closing.wish,
      refrain: closing.refrain,
      elapsedDays: Math.round(
        (Date.parse(date(closing.id)) - Date.parse(date(opening.id))) / 86400000,
      ),
    },
    through,
  };
}
export type Page = ReturnType<typeof validate>;
