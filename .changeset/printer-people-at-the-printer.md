---
"edmund-harness": minor
---

The printer integration accounts for what people do at the printer without saying so.

- **A stop at the printer is a stop, not a failure.** The printer reports FAILED for a person cancelling and for its own fault alike, and names the cause 3 to 28 seconds later. Jobs used to be settled on the first report, so every stop was recorded as a failure with no reason. Now a stop is recorded at once and named when the cause arrives: stopped at the printer by a person (with how far it had got), Edmund's own approved cancel, a fault in Bambu's words, or no reason given. Jobs already recorded as failed whose cancel code is on record are corrected once.
- **One message per ending.** The three wake-ups every start set (state, finish, error) all fired on a stop, one of them telling Edmund to say the print was done. The runtime now reports a followed print's end itself, once, after the cause is known. An end that was seen and not yet told when the daemon stopped is told by the next one, and an end nobody saw is told late rather than never.
- **A restart at the printer is picked up.** When a person starts a stopped print again at the printer, its job is followed again, its wake-ups are set, the attempt is counted and its conversation is told. Nobody is asked to approve it.
- **Prints nobody asked Edmund for** (from the printer's screen, Bambu Handy or Bambu Studio) are written down and shown in the work log as not Edmund's, with what was loaded for them, and wake nobody.
- **Spool changes**: a spool taken out and put back with the same settings is recorded too, and any change in the AMS voids a filament confirmation given before it.
- **A look at the first layer.** Every followed print wakes its conversation with a photo once the first layer is down (`[printer] first_layer_check`, on by default). Four of the eleven stops were in the first 5% of the print.
- **How it came out.** `print_job update outcome` records a line about a finished or stopped print; the next job in that conversation shows the earlier ones, and `print_slice` says how prints with the same preset have gone on this printer.
- Fewer wake-ups for an ordinary print: "preparing to printing" and "printing to finished" no longer wake the conversation, and a print picked up part-way is not woken for progress marks it has already passed.
