---
"edmund-harness": minor
---

A print can be approved from a group the approver is in, on either line.

- An ask made from a group text goes into that group text, and the approver's yes is read from the text line's own record of it. Until now an ask from any SMS conversation went to the approver's DM in Messages. A reaction sent as a text is never read as words: it counts only as a like or dislike on the ask itself, and only when it quotes the ask.
- A print made in one conversation can be asked for from another the approver is in: their own chat, or a group with them in it. Asking brings the print there. Asks made for it elsewhere stop counting, it waits for a new yes, and from then on that conversation starts it and hears how it ends. From a conversation the approver is not in it is still refused.
- Letting someone approve their own prints is still answered in Messages only.
- `print_request_approval` reads the printer only when a check needs it, so a refusal the job's record alone decides no longer waits on the printer.
- A yes answers the last thing that was asked. Once the assistant has asked something else in the chat after the ask, only a reply that says yes or no and nothing more is taken as the answer to the ask, on both lines. Replayed over 135 answered asks, this reads 126 as before and stops reading 9 replies to other questions as decisions.
- To a cancel ask, "print it" and the like are a no, not a yes.
