---
"edmund-harness": minor
---

The mirror's quick voice can answer on an OpenRouter model (`[mirror] quick_openrouter_model`), run through a local opencode server, with `quick_model` behind it when it fails or says nothing for four seconds. Its instructions are built from the persona files at start, and each question carries short notes drawn only from the home facts, one household's shopping list and dinners, and what was said at the mirror. `scripts/mirror-quick-exam.ts` compares two models on a made-up household.
