---
"edmund-harness": minor
---

Put the skills in front of the model, and stop telling it to go and look.

- Measured over the 90 days to 2026-11-29: a skill was loaded on 1.4% of conversation turns (158 of 10,926), a curated one on 0.3%. 283 of the 532 loads in the log were one scheduled job. When the model did call `list_skills` it loaded a skill half the time (121 of 235 calls), so matching an ask to a skill was not the problem. It looked on about one turn in seventy, and less each month (122, 99, 44 calls) while a paragraph in every prompt told it to always look first.
- The system prompt now carries an index of every skill the conversation has: its name and the ask it is for, one line each (`src/skills/index-text.ts`). The paragraph that told the model to check the catalogue is removed, with the figures in it, which had stopped being true.
- The line comes from a new optional `when:` in a skill's frontmatter, at most 100 characters. Every tracked skill has one and a test fails for one that does not. A skill without it (the curator's) is shown by the start of its description.
- The index has a hard ceiling of 5,400 characters. Past it, lines are shortened before any skill is left out, then names alone are shown, then the names that fit with a count of the rest. It is sorted by name and carries no dates, counts or read state, so the prompt changes only when the catalogue does.
- It is built from `visibleSkills`, the list `list_skills` shows, so a skill written in one conversation is not named in another and a disabled skill or one whose integration is off is named in none. Guests on the reduced loadout get no index.
- The model runtime sits below skills in the layering, so the index is handed in: `skillIndex` is a required field of `RunInput`, and the four places that start a turn build it. The typecheck fails a new one that does not.
- Cost, measured: the prompt is about 3,400 characters longer than before (about 850 tokens, 4% of the operator's), which at November's volume is roughly $13 to $18 a month.
- The shared prompt version stamp is bumped.
