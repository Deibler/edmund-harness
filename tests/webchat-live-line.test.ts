/** What the page reads again, and when: its lists are read once as it opens, and after a turn. */
import { expect, test } from "bun:test";

test("the lists are read once as the page opens, and again after a turn or a lost line", async () => {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/live-line.ts`], {
    stdout: "pipe",
    stderr: "inherit",
  });
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
    "the page opened": 1,
    "the line said nothing is running": 0,
    "a turn began": 0,
    "the turn ended": 1,
    "the line came back": 1,
  });
});
