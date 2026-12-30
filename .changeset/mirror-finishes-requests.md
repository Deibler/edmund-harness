---
"edmund-harness": patch
---

The mirror finishes what it was asked: talking over it adds to the request, only a clear stop cancels, and nothing is dropped without a word or a sign. An optional quick voice (`[mirror] quick_model`) answers every turn and hands longer work to the full assistant.

With `quick_model` set, a long job never holds up the next question. Without it
(the backup path), a known limit: a question asked during a long job is kept,
and answered when the job ends.
