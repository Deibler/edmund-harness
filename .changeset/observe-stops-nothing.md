---
"edmund-harness": patch
---

A security watch in `observe` mode alerts and never stops anything, everywhere the mode is read.

- A chat that an enforcing watch paused no longer stays paused when the mode changes. The pause was a line in `data/watch/state.json` that the runner obeyed whatever the mode, so a deployment switched to `observe` kept refusing that chat's turns. A watch started in any other mode now lets the pauses go, and the runner holds a chat only while the watch enforces.
- A publish the gate would have refused is no longer let through in silence. A file with a credential in it, a share folder with one, and a link that answers a visitor with no key each text the operator (`let-through`), from the tool hook and from `scripts/publish-gate.ts`. The script used to print "Not published. Nothing was started." and then publish; it now says what it did.
- A call no longer waits for its own alert to be sent.
- A lockdown holds under `observe` too. It is the operator's switch, and its two refusals in the tool hook (the web tools, a message to anyone but the operator) used to follow the mode, so `LOCKDOWN` did less than the docs said on a watch that only observes.
