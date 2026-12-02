---
"edmund-harness": minor
---

The text-message line answers the people it knows, says so when it does not, and can be reached from iMessage.

- A number may text the line when the assistant texted it first, when it is in a group text on the line with someone the operator can name, or when the operator lets it in. Before, only the operator's address book counted: the assistant texted a person from the line and her seven replies were dropped.
- A text from anyone else is held for 30 days instead of dropped. Once the sender has been quiet for 90 seconds, the operator's own conversation is told who texted and what they said. `sms_admit(handle)` there lets the number in and hands the held texts and their photos to the conversation with that number; `sms_held()` lists what is waiting.
- `list_contacts` shows group texts on the SMS line and marks people reached on it. `message_contact` reaches both: a group text by its `sms:CH…` id, a person with `channel: "sms"`. The session there answers over SMS.
