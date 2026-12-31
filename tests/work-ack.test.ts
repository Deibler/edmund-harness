import { expect, test } from "bun:test";
import { needsWorkAck, workAck } from "../src/channels/work-ack.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

test("the fallback is limited to clear work requests", () => {
  for (const task of [
    "\uFFFC Can you make a few decorations to fit the house? I want to add them separately.",
    "Could you please edit the attached photo?",
    "Edmund, research the different options",
    "Build a print-ready page",
    "Can you review the work you did on the cutout? Make a short video.",
    "Please animate the poster",
  ])
    expect(needsWorkAck(task)).toBe(true);
  for (const text of [
    "I printed out a few sizes",
    "Perfect",
    "Dinner ideas tonight?",
    "When does it close?",
    "Can you make sure the store is open?",
    "I might make a cake.",
    "Make a flyer quietly",
    "Create a page, no updates please",
    "Edit this but don’t text until it's done",
    "Please make the card and just send the result",
  ])
    expect(needsWorkAck(text)).toBe(false);
});

function pending() {
  const out: string[] = [];
  const controller = new AbortController();
  let sent = false;
  const ack = workAck(
    controller.signal,
    () => sent,
    (text) => out.push(text),
    5,
  );
  return {
    ack,
    controller,
    out,
    markSent: () => {
      sent = true;
    },
  };
}

test("many tool steps in one silent task produce one short text", async () => {
  const { ack, out } = pending();
  await Bun.sleep(15);
  expect(out).toEqual([]);
  for (let i = 0; i < 36; i++) ack.working();
  await Bun.sleep(15);
  ack.working();
  await Bun.sleep(15);
  expect(out).toEqual(["I'm on it."]);
});

test("an earlier note, tool delivery, canceled task or quick answer prevents the fallback", async () => {
  const note = pending();
  const tool = pending();
  const canceled = pending();
  const quick = pending();
  note.ack.close();
  for (const item of [note, tool, canceled, quick]) item.ack.working();
  tool.markSent();
  canceled.controller.abort();
  quick.ack.close();
  await Bun.sleep(20);
  for (const item of [note, tool, canceled, quick]) expect(item.out).toEqual([]);
});
