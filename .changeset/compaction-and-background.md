---
"edmund-harness": minor
---

Conversations compact less often and cost less to keep going. A compaction's summary has a set length, and the stretch it replaces is written to disk first, where the model can search it. Every kind of turn is sized when it ends, scheduled jobs and finished background work included. The prompt no longer changes with who started a turn, and runs that end with their work use the five minute cache.

Work in the background is looked after in one place. At most `[claude] agent_max_running` sub-agents run at once (8 by default) and the rest wait in line. Results that arrive while a conversation is busy are handled by one turn. `list_agents`, `edmund agents` and the dashboard show agents and tool jobs together; `list_bg_jobs` is gone.
