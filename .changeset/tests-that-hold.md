---
"edmund-harness": patch
---

Tests no longer depend on how quick the machine is. Those about timers run on a clock of their own, the rest wait for what happens instead of for a number of milliseconds, and the whole suite takes about half as long. `bun run test:stalls` runs tests while stopping them at random moments, and CI does so to every test file a pull request adds or changes. A Wrapped page now measures its chapters again when a font arrives late, so the last chapter is where the page says it is.
