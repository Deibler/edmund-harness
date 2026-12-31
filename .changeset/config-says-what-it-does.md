---
"edmund-harness": patch
---

`edmund config show` no longer prints credentials: it hides the same values the dashboard does, and lists sections in the order of the file. `config.example.toml` shows every setting there is, `groups` stands under `[allowlist]` where it is read, and the daemon names any key in `config.toml` that nothing reads. A save that cannot keep a backup of `config.toml` is refused and says why. Three settings that did nothing are gone: `[claude] context_window_tokens`, `[sms] history_messages` and `[instant_share] expire_minutes`.
