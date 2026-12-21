import { z } from "zod";

const offset = z.number().int().nonnegative().optional();
export const yearTools = {
  search_year: {
    description:
      "Search all eligible messages in this conversation and year for any of these literal phrases, ignoring case. Pass an empty phrases array to browse the archive without keywords. Try alternative language, earlier origins and exceptions. Pass next as offset to continue. Dates are optional, inclusive YYYY-MM-DD.",
    inputSchema: z.strictObject({
      phrases: z.array(z.string().trim().min(1).max(120)).max(10),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
      offset,
    }),
  },
  read_exchange: {
    description:
      "Reopen a message by id with the surrounding turns in the same conversation. Replies are context only and cannot be cited. Page with next to read longer exchanges.",
    inputSchema: z.strictObject({
      id: z.number().int().positive(),
      radius: z.number().int().min(0).max(20).optional(),
      offset,
    }),
  },
  read_notes: {
    description:
      "Browse this chat's memory and project index for leads. Never cite notes. Confirm clues against the year's messages. Use next to continue.",
    inputSchema: z.strictObject({ offset, phrase: z.string().trim().min(1).max(120).optional() }),
  },
};
