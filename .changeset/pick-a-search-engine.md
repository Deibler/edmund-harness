---
"edmund-harness": minor
---

`web_search` has a choice of engine: Brave, OpenAI's and Claude's own web search, and DuckDuckGo in the Mac's own hidden browser. The assistant and its helpers pick one with `engine`, each described by what it is good at, and only the ones set up are offered (`[web_search]`, `[keys].brave`). The three new ones have no search fee: two run on the sign-in of the Codex and Claude Code CLIs, and the third needs neither a key nor a plan.

With none picked, a conversation asks the fastest first and helpers leave Brave for last. Brave is spared once 15% of its month is left, and on a plan that bills every search. When an engine gives no answer the next one is asked, and the result says which answered.
