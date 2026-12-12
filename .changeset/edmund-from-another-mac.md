---
"edmund-harness": minor
---

Run `edmund` from another Mac: `bin/edmund-remote` sends each command over ssh to the Mac that runs the harness, so every command and flag works from a laptop as it does there (docs/cli.md, "From another Mac"). `edmund logs -f` now stops its `tail -F` when it is killed, when its terminal or ssh session closes, and when its reader goes away. Only Ctrl-C did before, and an orphaned tail followed the log until someone killed it.
