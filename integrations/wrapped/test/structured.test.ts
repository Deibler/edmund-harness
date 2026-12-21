import { expect, test } from "bun:test";
import { z } from "zod";
import { Story } from "../src/story.ts";
import { OutputFailure, structured } from "../src/structured.ts";

const selection = {
  label: "source selection",
  schema: z.strictObject({ ids: z.array(z.number().int()).max(36) }),
};

test("a broken selection and an invalid field are retried privately within the same stage", async () => {
  const output = ['Here is the JSON. {"ids":[1]}', '{"ids":["private text"]}', '{"ids":[41,42]}'];
  const progress: string[] = [];
  const result = await structured(
    selection,
    async (schema, repair) => {
      expect(schema).toEqual({
        type: "object",
        additionalProperties: false,
        required: ["ids"],
        properties: { ids: { type: "array", items: { type: "integer" } } },
      });
      if (output.length === 1) expect(repair).toContain("ids.0");
      expect(repair).not.toContain("private text");
      return output.shift()!;
    },
    (s) => progress.push(s),
  );
  expect(result).toEqual({ ids: [41, 42] });
  expect(progress).toEqual([
    "Retrying source selection · attempt 2 of 3",
    "Retrying source selection · attempt 3 of 3",
  ]);
});

test("incomplete responses have a finite retry budget with a named stage", async () => {
  let requests = 0;
  await expect(
    structured(
      selection,
      async () => {
        requests++;
        return null;
      },
      () => {},
    ),
  ).rejects.toThrow(OutputFailure);
  expect(requests).toBe(3);
});

test("a negative review and a deliberate skip each finish after one call", async () => {
  const noRetry = () => {
    throw Error("Retried a decision");
  };
  const review = { approved: false, issues: ["Check the claim."] };
  expect(
    await structured(
      {
        label: "story review",
        schema: z.object({ approved: z.boolean(), issues: z.array(z.string()) }),
      },
      async () => JSON.stringify(review),
      noRetry,
    ),
  ).toEqual(review);
  expect(
    await structured(
      { label: "story writing", schema: Story, allowSkip: true },
      async (schema) => {
        expect(schema).toMatchObject({
          type: "object",
          additionalProperties: false,
          required: ["story"],
        });
        return '{"story":null}';
      },
      noRetry,
    ),
  ).toEqual({ skip: true });
});
