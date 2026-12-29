/**
 * What a step is called where a person reads it. The runner's own words
 * (`activityDetailForTool`) are for a status line of ours, and some of them
 * only mean something to whoever built it.
 */
const PLAIN: Record<string, string> = {
  "running a command": "working on the computer",
  "running a sub-task": "giving a job to an agent",
  "checking what it remembers": "checking what he remembers",
  "working on it": "working",
};

export const plainStep = (label: string): string => PLAIN[label] ?? label;
