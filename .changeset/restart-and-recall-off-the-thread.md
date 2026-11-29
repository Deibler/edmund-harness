---
"edmund-harness": minor
---

The assistant can restart its own daemon safely, and a start no longer freezes on the recall index.

- `restart_daemon`, in the operator's own conversation: the next start is tried without starting (every module loaded, the boot checks run), the restart waits for a quiet moment, and a separate process restarts the daemon and waits to see it ready. Whoever asked is told how it went. If the daemon does not come back, the operator is texted what the failed start said. `edmund restart` checks first and waits afterwards in the same way.
- A start refused by an empty file at a database's old path now moves the file aside and starts. A file with anything in it is still refused, with a message that says what to do about it.
- The boot check of the recall index's FTS shadow reads its size table and a sample of its map instead of walking the text: 37 s of every start on a 3 GB index, now under 4 s for the whole of recall's setup.
- The search cache is kept as a file between runs and checked row by row against the index when loaded: 2 s alone and 6 s during a boot, instead of 26 to 40 s. A message that arrives during a load waits for it instead of finishing it in one block. A session's `semantic_search` reads the same file.
- The indexer walks the sandboxes in a child process, and counts them in the same pass.
- The loop monitor starts with the boot, and every boot logs how long it took.
