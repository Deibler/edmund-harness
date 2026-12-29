---
"edmund-harness": minor
---

A conversation comes out of a compaction much smaller. Claude Code carries the user's earlier messages over word for word, and it took everything the harness adds to a turn (recent thread, recall, changed notes, scheduled jobs) for the user's own words. Those are now marked, so the model still reads them on the turn they belong to and a compaction keeps only what people said. The `[compaction] done` line says how much was carried over, and warns if the harness's own text is in it again.
