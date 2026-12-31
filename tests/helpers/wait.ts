import { ranFor, timeIsOwn } from "./clock.ts";

/** Long enough that only a broken test reaches it, on any machine. */
const NEVER_MS = 30_000;

/**
 * Wait until it is so, and go on at once when it is. There is no limit to
 * give: a short one saves nothing when the test passes, and fails it when the
 * machine stops for a moment.
 */
export async function until(
  is: () => boolean | Promise<boolean>,
  /** What to say when it never is; the condition itself, unless there is more to tell. */
  what = () => is.toString().replace(/\s+/g, " "),
): Promise<true> {
  const end = Date.now() + NEVER_MS;
  const began = ranFor();
  // On a clock of its own a test is through thirty seconds in an instant, and
  // a file may still be on its way from the disk.
  const over = () => Date.now() > end && !(timeIsOwn() && ranFor() - began < 5_000_000);
  // Looked at once more after the limit: a process that was held comes back late.
  for (let last = false; ; last = over()) {
    if (await is()) return true;
    if (last) throw new Error(`never happened: ${what()}`);
    await Bun.sleep(5);
  }
}
