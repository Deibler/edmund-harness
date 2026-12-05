---
"edmund-harness": minor
---

The operator can force a proactive message, and the Brown nose pages say what is happening.

- **Force a brownnose.** From the dashboard (a Force button on every chat) or `edmund sessions brownnose invoke <key> --yes [--nudge "…"]`. The ghost prepares it as on any tick and the main model writes it; only the answer is fixed. An optional nudge, in the operator's words, steers what it is about. It is held where each "no" used to come from: the ghost's decision tool turns `act:false` back, the queue lets it replace a queued message and skip the 48 hour spacing, the send-time rechecks skip the weekly cap and the unanswered-message rule, and the main model's envelope has no veto. A chat that is switched off still refuses it, and allowed hours still make it wait.
- **The Brown nose page, rebuilt.** Each chat shows the one thing in the ghost's way in plain words (waiting on a reply, resting until a time, at the weekly limit, outside allowed hours, ready), worked out from the same functions the gates use. The last 7 days are counted from a look at a chat to a message that got an answer. Queued messages across every chat can be sent now or cancelled. Recent attempts show what the chat itself holds of each message. A chat's page merges fires and decisions into one timeline.
- **A run started from the page is followed, not waited on.** Force and "ask the ghost" answer at once; the page shows preparing, queued, being written, and sent, read from the queue and the fire record each time, so it says the same after a reload.
- A message the main model vetoed, or one that failed, is shown as not sent. The page had shown both as "pending" and counted them in the week's total.
- A queued fire that is dropped at send time writes its reason to the chat's decision log. It used to leave only a log line, so the ghost's next tick read the earlier decision to act as a message sent.
- A look started from the dashboard reads a text-message chat from the line's own store. It had read chat.db, which holds nothing for those chats, so the ghost was shown an empty conversation.
- A person's text-message chat and their iMessage chat share a sandbox folder; each now reads only its own lines of the shared decision log.
- 48 hour spacing for a look started from the dashboard counts from the last message that reached the person, not from one the main model vetoed.
- `sessions brownnose` sets a chat up with the same defaults as everything else (it had carried its own, older ones).
