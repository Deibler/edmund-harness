---
"edmund-harness": minor
---

A decision model can name the skill an incoming message is a job for.

- With `[skill_suggest] enabled = true`, each incoming message is scored against the skills that conversation has: one request to Jev through OpenRouter, one yes-or-no question per skill, the skill's own `when:` line as the criterion (`src/skills/suggest.ts`). A skill at or over `threshold` (0.9) is named in that turn's envelope, at most `max` (2), through the line that already existed for this and had been switched off.
- The skills are read from the registry on every message, so a new skill is scored from its first message and there is no list to keep.
- A skill the conversation already has in view is not asked about.
- A turn is never kept waiting: one try, beside recall, and no longer than `deadline_ms` (1,500). Late, failed, below the threshold and switched off all mean no suggestion. `askJev` takes `tries` and `attemptTimeoutMs` so a call that is only worth having quickly does not hold one of the three slots the address check and the screen guard share.
- Measured with five made-up messages and 37 skills: 0.16 to 0.33 s and $0.00018 a request. Clear asks scored 0.98 for the right skill and "lol ok thanks" scored nothing over 0.02, with unrelated skills as high as 0.80 on one message, which is why the threshold starts at 0.9. That is a starting value, not a calibration.
- Every decision is logged with its top five scores, the threshold, the time and the cost, and without the message (`[skills] suggestion`).
- Off by default: it sends the text of every incoming message to the model's provider.
