---
"edmund-harness": minor
---

Parts of the system prompt can be kept to some people. `[audiences]` names a list of people once, and `[[prompt_sections]]` says which file in `persona/` goes to which audience, with an optional longer file those same people can have the assistant open. A group chat gets a section only when everyone in it is on the list.

`HOME.md` is the first of these. It used to be in every conversation except a guest's; without a `[[prompt_sections]]` in `config.toml` it now goes to the operator's own conversation only.
