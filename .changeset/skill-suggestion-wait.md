---
"edmund-harness": patch
---

A skill suggestion is taken when it has come, however long ago it was asked for.

- The first real message scored after `[skill_suggest]` went in logged its answer 1,442 ms after asking, against a 1,500 ms deadline, and 17 ms after recall finished. Recall had held the daemon's one thread for 1,320 ms of that. A deadline counted from the start would have expired, on a slower recall, with the answer already there and nobody free to read it. Recall takes over a second on about one message in eight (140 of 1,130 in eleven days) and over 1.5 seconds on one in twenty-three.
- A turn now reads the answer at the moment it is ready to use one (`takeSuggestion`). An answer that has arrived is taken. One that has not is waited for `wait_ms` more (400) and no longer.
- `[skill_suggest] deadline_ms` is replaced by `wait_ms`. The request keeps a bound of its own (5 s, one try), which bounds the request and not the turn.
