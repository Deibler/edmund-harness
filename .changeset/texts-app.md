---
"edmund-harness": minor
---

Read and answer the text-message line the way Messages shows iMessage.

- The dashboard has a `/texts` page: every SMS conversation and group text, bubbles, photos and voice memos inline, and a field to type in. What is typed goes out as the assistant, through the same sender as its own replies. Numbers that are held are listed apart with a "Let in" button.
- `native/texts-app/build.sh` builds a Mac app that is that page in its own window. With its path in `[dashboard].texts_app`, the dashboard opens it in the background whenever the harness starts.
