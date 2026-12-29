import { z } from "zod";

/** What Edmund fills in to start, steer, read and stop a job (jobs.ts). */

const When = z
  .enum([
    "finishes",
    "fails",
    "asks",
    "is_blocked",
    "goes_quiet",
    "posts_finding",
    "near_time_limit",
    "all_done",
  ])
  .describe("What has to happen. all_done is every other helper on the job.");
const About = z
  .string()
  .optional()
  .describe("The helper it is about, by name. Leave out for any of them.");
const Topic = z.string().optional().describe("For posts_finding: only on this topic.");
const HelperInput = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(24)
    .describe(
      "Its part in a word or two, as the person would say it: 'Forecast', 'Prices'. They see it.",
    ),
  role: z.string().trim().min(3).max(160).describe("What it answers for, in a line."),
  brief: z
    .string()
    .trim()
    .min(40)
    .describe(
      "What to do, and what to hand in: how many, how long, in what form. Then what it cannot know: limits, what was tried, exact paths and addresses. The last messages of this conversation and what is settled about the subject go with it by themselves.",
    ),
  starts_when: z
    .object({ when: When, who: About, topic: Topic })
    .optional()
    .describe("Hold it back until this happens, then it starts by itself. Leave out to start now."),
  copy_of_me: z
    .boolean()
    .optional()
    .describe(
      "Start it as a copy of you, with this whole conversation in mind. For work a brief cannot carry. It runs on your model and reads all of this at every step, so it costs many times what an ordinary helper does.",
    ),
});
const TriggerInput = z.object({
  when: When,
  who: About,
  topic: Topic,
  minutes: z
    .number()
    .int()
    .min(3)
    .max(60)
    .optional()
    .describe(
      "For goes_quiet, how long it has been silent (10, at most 14). For near_time_limit, how much of its 90 minutes is left (15).",
    ),
  do: z
    .enum(["wake_me", "message"])
    .describe("Tell you, or tell a helper. One that had finished takes its work up again."),
  to: z.string().optional().describe("For message: the helper's name. Leave out to tell everyone."),
  text: z
    .string()
    .trim()
    .min(2)
    .max(4_000)
    .optional()
    .describe("For message: what it is told. For wake_me: a note to yourself on what to do then."),
  every_time: z
    .boolean()
    .optional()
    .describe("Each time it happens, up to five. Otherwise only the first."),
});
export const StartInput = z.object({
  title: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .optional()
    .describe(
      "What it is for, in two to six plain words: 'Saturday's roof'. Needed for a new job.",
    ),
  they_get: z
    .string()
    .trim()
    .min(5)
    .max(200)
    .optional()
    .describe("What the person will have at the end, in a line. Needed for a new job."),
  helpers: z
    .array(HelperInput)
    .min(1)
    .max(8)
    .describe(
      "One for each part that can be worked on by itself. Most jobs need one. More than one is for parts that are really separate, or one that does the work and one that checks it.",
    ),
  topics: z
    .array(z.string().trim().min(2).max(60))
    .max(12)
    .optional()
    .describe("What findings may be about, when you want them sorted: ['weather', 'prices']."),
  triggers: z
    .array(TriggerInput)
    .max(12)
    .optional()
    .describe(
      "What should happen by itself meanwhile. You are told of questions, blockers, failures and the end without one.",
    ),
  job: z.string().optional().describe("Add these helpers to a job you already have, by its id."),
});
export const PostInput = z.object({
  job: z.string().describe("The job's id."),
  text: z.string().trim().min(2).max(8_000).describe("What to say."),
  to: z
    .string()
    .optional()
    .describe("One helper's name. Leave out for everyone, or when `reply_to` says who."),
  reply_to: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("The number of the post you answer. It goes to whoever wrote it."),
  decision: z
    .enum(["mine", "theirs"])
    .optional()
    .describe(
      "Set when this settles something for the job: 'mine' if you decided, 'theirs' if you are passing on what the person said. It is kept as the job's notes.",
    ),
  urgent: z
    .boolean()
    .optional()
    .describe(
      "Stop them in the middle of a step to hear it. Otherwise they hear it at their next step.",
    ),
});
export const RedirectInput = z.object({
  job: z.string().describe("The job's id."),
  helper: z.string().describe("Its name."),
  task: z
    .string()
    .trim()
    .min(20)
    .max(20_000)
    .describe("The whole of its new task, as you would brief it. It is in place of the old one."),
  why: z.string().trim().min(3).max(500).describe("What changed, in a line. It is told."),
});
export const WrongInput = z.object({
  post: z.number().int().positive().describe("The number of the post that is wrong."),
  why: z.string().trim().min(3).max(1_000).describe("What is wrong with it, and what is right."),
});
export const ReadInput = z.object({
  job: z.string().optional().describe("The job's id. Leave out to see everything you have going."),
  helper: z
    .string()
    .optional()
    .describe("Only this helper: its brief, its posts, its whole result."),
  kind: z
    .enum(["finding", "decision", "question", "update", "done"])
    .optional()
    .describe("Only posts of this kind."),
});
export const StopInput = z.object({
  job: z.string().describe("The job's id."),
  helper: z.string().optional().describe("Only this one. Leave out to stop the whole job."),
  why: z.string().trim().min(3).max(300).describe("Why, in a line. It is kept with the job."),
});

export type StartArgs = z.infer<typeof StartInput>;
