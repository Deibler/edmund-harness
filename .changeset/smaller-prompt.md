---
"edmund-harness": minor
---

Every conversation and sub-agent starts about 13,000 tokens smaller. The CLI's own skill list and the built-in tools a chat assistant has no use for are no longer sent. Skills from `[claude] plugin_dirs` are in the assistant's own skill list instead, one line for each plugin, and open with `read_skill`. The printer and weather instructions in the prompt are shorter, with the steps left to their skills.

A restart that was asked for now waits for scheduled jobs too. It counted only the turns a message had started, and could cut a job off in the middle.
