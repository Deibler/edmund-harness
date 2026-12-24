import { z } from "zod";

/** What a person sees a background task called. The same words wherever one is started. */
export const TaskTitle = z
  .string()
  .min(2)
  .optional()
  .describe(
    "What this is for, in two to six plain words, the way the person would say it: 'Robot wiring pages', 'Shingle prices nearby'. They see it on the Tasks page of the website, so always give one. Never a role, a tool or a model's name.",
  );
