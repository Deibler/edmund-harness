/** The tests' own clock (helpers/clock.ts) and what it has to wait for. */
import { expect, test } from "bun:test";
import { onItsOwnClock } from "./helpers/clock.ts";

test(
  "a thread that is slow to answer has not used up the time it is given",
  onItsOwnClock(async () => {
    // As long as a thread takes to start on a machine that is busy.
    const source = `const till = Date.now() + 60; while (Date.now() < till); postMessage("done");`;
    const thread = new Worker(URL.createObjectURL(new Blob([source])));
    try {
      const answer = await new Promise((answered) => {
        thread.onmessage = (event) => answered(event.data);
        setTimeout(() => answered("out of time"), 10_000);
      });
      expect(answer).toBe("done");
    } finally {
      thread.terminate();
    }
  }),
);
