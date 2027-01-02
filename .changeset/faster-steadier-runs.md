---
"edmund-harness": patch
---

Replies start sooner. The model's process is started while a text is still being held, when none is warm for that conversation, and the eight tools used most often are there from the start instead of being looked up. A memory restart counts only what a restart would free, so helpers that hold a lot of memory no longer restart the daemon. Starting a session ahead of its turn no longer uses up the notes meant for that turn. Log lines from a warm worker carry the turn they belong to. The browser tools run without their usage reporting, which was a process of its own beside each worker.
