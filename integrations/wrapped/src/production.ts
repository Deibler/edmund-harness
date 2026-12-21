import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "../../../src/config/config.ts";
import { checkpoints, runScope } from "./checkpoint.ts";
import { directionTeam, writingBrief } from "./director.ts";
import {
  EditorialFailure,
  GroundingFailure,
  Study,
  checkComposition,
  compose,
  copyedit,
  critique,
  type modelWriter,
  researchYear,
  reviewForDelivery,
  sessionAuthor,
  studySources,
  writingSources,
} from "./editor.ts";
import { type ReflectionNotes, considerReflections, reflectionSchema } from "./reflections.ts";
import { originals } from "./research.ts";
import { checkScenes, illustrate } from "./scenes.ts";
import { Story, type Year, validate } from "./story.ts";
import { OutputFailure } from "./structured.ts";
import { meta, runWorkflow } from "./workflow.js";

type Writer = ReturnType<typeof modelWriter>;
type Plan = z.infer<typeof Study>["plan"];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function writeReviewed(
  data: Year,
  model: string,
  author: Writer,
  editor: Writer,
  plan: Plan,
  direction: string,
  expanded: ReturnType<typeof writingSources>,
  reflections: ReflectionNotes,
  saved: ReturnType<typeof checkpoints>,
) {
  let previous: Story | undefined;
  const rejected = new Set<string>();
  let revision = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const prior: Story | undefined = previous;
      const instructions = [direction, revision].filter(Boolean).join("\n");
      const draft: Story = await saved.step(
        `draft${attempt}`,
        [plan, reflections, instructions, prior],
        (value) => checkComposition(data, value, plan, reflections),
        async () => {
          console.log(
            `stage ${attempt ? "Revising the story" : "Writing with this chat’s Edmund"} · ${model}`,
          );
          return compose(data, author, instructions, expanded, prior, plan, reflections);
        },
      );
      previous = draft;
      // Persist only negative feedback. A recovered rejection must lead to
      // a revision, never a second vote on the unchanged text.
      const rejection = await saved.step<string | null>(
        `rejection${attempt}`,
        [plan, draft],
        (value) => z.string().min(1).max(12100).nullable().parse(value),
        async () => {
          console.log("stage Checking the story against their messages");
          try {
            await critique(data, draft, editor, plan);
            return null;
          } catch (error) {
            if (error instanceof EditorialFailure) return error.message;
            throw error;
          }
        },
        (value) => value !== null,
      );
      if (rejection) throw new EditorialFailure(rejection);
      return previous;
    } catch (e) {
      if (previous && e instanceof EditorialFailure) {
        rejected.add(digest(previous));
        if (attempt === 2 && rejected.size > 1) {
          console.log("stage Correcting flagged passages");
          const edited = await copyedit(data, previous, e.message, editor);
          if (rejected.has(digest(edited))) throw e;
          console.log("stage Rechecking corrected story");
          await critique(data, edited, editor, plan);
          return edited;
        }
      }
      if (
        attempt === 2 ||
        e instanceof OutputFailure ||
        !(e instanceof Error) ||
        /budget|model call|suitable story|Too little|Not enough/.test(e.message)
      )
        throw e;
      revision = e.message.slice(0, 12000);
    }
  }

  throw Error("No reviewed story was produced.");
}

export async function produce(
  data: Year,
  config: Config,
  dir: string,
  direction: string,
  generatingAuto: boolean,
  editor: Writer,
  writer?: Writer,
  resume = false,
) {
  const { model, author, identity } = writer
    ? { model: "test", author: writer, identity: "test" }
    : sessionAuthor(config, data.sessionKey);
  // Traversing a saved dependency is not work in that phase. Announce
  // only the first actual operation, including fresh mandatory reviews.
  let pendingPhase = "";
  function announce() {
    if (!pendingPhase) return;
    console.log(
      `stage ${meta.phases.indexOf(pendingPhase) + 1}/${meta.phases.length} · ${pendingPhase} · directed by this chat’s Edmund · ${model}`,
    );
    pendingPhase = "";
  }
  const saved = checkpoints(dir, runScope(data, config, identity, direction), {
    resume,
    onWork: announce,
  });
  const team = directionTeam(config, data, author, editor, saved, direction, writer);

  let initialCount = 0;
  return runWorkflow({
    phase(name) {
      pendingPhase = name;
    },
    agent: {
      ...team,
      async direct(research) {
        const assignments = await team.direct(research);
        initialCount = assignments.length;
        return assignments;
      },
      study: () =>
        saved.step(
          "study",
          null,
          (value) => Study.parse(value),
          async () => {
            const { plan, audit } = await researchYear(
              config,
              data,
              () => studySources(data, editor, (msg) => console.log(`stage ${msg}`)),
              writer,
              saved,
            );
            return { plan, audit };
          },
        ),
      async write(study, decision, branches) {
        const plan = writingBrief(study, decision, branches);
        const expanded = writingSources(data, plan);
        const schema = reflectionSchema(expanded.messages);
        const reflections = await saved.step(
          "reflections",
          [plan, decision],
          (value) => schema.parse(value),
          async () => {
            console.log("stage Looking for the personal choice behind the advice");
            return considerReflections(data, expanded.messages, author, {
              plan,
              decision,
              direction,
            });
          },
        );
        let resumed = true;
        const draft = await saved.step(
          "story",
          [plan, decision, reflections],
          (value) => {
            validate(data, value);
            return Story.parse(value);
          },
          async () => {
            resumed = false;
            const instructions = [
              direction,
              "Edmund’s direction for this story",
              decision.throughline,
              ...decision.decisions.map((d) =>
                d.use ? d.instruction : `Leave out this angle. ${d.instruction}`,
              ),
            ]
              .filter(Boolean)
              .join("\n");
            return writeReviewed(
              data,
              model,
              author,
              editor,
              plan,
              instructions,
              expanded,
              reflections,
              saved,
            );
          },
        );
        if (resumed) {
          announce();
          console.log("stage Rechecking the recovered draft against the current evidence");
          await critique(data, draft, editor, plan);
        }
        return draft;
      },
      illustrate: (story) => illustrate(story, editor, saved),
      async inspect(story, images, study, decision, branches) {
        announce();
        let final = story;
        if (generatingAuto) {
          console.log("stage Checking personalization, privacy and illustration choices");
          try {
            await reviewForDelivery(data, story, images, editor);
          } catch (error) {
            if (!(error instanceof GroundingFailure)) throw error;
            console.log("stage Correcting a factual detail and rechecking the edition");
            final = await copyedit(data, story, error.message, editor);
            await critique(data, final, editor, writingBrief(study, decision, branches));
            await reviewForDelivery(data, final, checkScenes(final, { scenes: images }), editor);
          }
        }
        const evidence = writingBrief(study, decision, branches).findings.flatMap(
          (f) => f.evidence,
        );
        const months = originals(data).map((m) => [m.id, m.day.slice(0, 7)] as const);
        const byId = new Map(months);
        return {
          story: final,
          images,
          research: {
            ...study.audit,
            director: model,
            activeMonths: new Set(byId.values()).size,
            researchedMonths: new Set(evidence.map((id) => byId.get(id))).size,
            searches: study.audit.searches + branches.reduce((n, b) => n + b.searches, 0),
            exchanges: study.audit.exchanges + branches.reduce((n, b) => n + b.exchanges, 0),
            cited: new Set(evidence).size,
            investigations: branches.length,
            followUp: branches.length > initialCount,
          },
        };
      },
    },
  });
}
