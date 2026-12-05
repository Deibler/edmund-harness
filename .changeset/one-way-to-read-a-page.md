---
"edmund-harness": minor
---

One tool reads a page, and it gets past most walls on its own.

- `web_fetch` asks other readers when a site turns a plain request away: the Cloudflare renderer (when `[cloudflare]` is set), Safari's engine on the Mac, then the newest copy in the Wayback Machine. On the 50 pages that had walled it over ten days, a plain request opened none; in this order 47 to 49 were read from run to run. The model had been calling `cf_markdown` by hand for this, about ten times a day, each one a background job and another turn.
- Safari's engine is a small Swift helper (`src/web/native/page-reader.swift`, compiled on first use): WebKit with nothing on screen, an in-memory data store so no login is sent and nothing is kept, no sound, and every load to this machine or the local network refused, in a redirect and from inside a page. Alone it opened 45 of the 50, against 33 for the renderer and 23 for headless Chrome. It asks plainly first and under Safari's name only after a wall: sites behind one common check passed without the name and stalled with it, and two big shops answered only with it. Safari itself is not driven, because it carries whatever it is signed in to.
- Where the engine can be built, headless Chrome is no longer asked: the engine read every page only Chrome had read, and Chrome follows a redirect to a private address. Elsewhere Chrome stays, and no longer announces itself as headless (0 of 54 walled pages with that word in its name, 23 of 50 without).
- A stored copy says its date at the top of the result. An address that carries a credential is never handed to the archive, a page that is gone is reported gone, and a sign-in page sent in place of the page asked for is reported as not read.
- `web_fetch` reads PDFs (through `pdftotext`) and JSON, which it used to refuse as unsupported.
- A page with almost no text on it (an app shell) is rendered before it is returned.
- The prompt names one tool to search and one to read. The `cf_*` reading tools and the CLI's own `WebSearch` and `WebFetch` are no longer offered for it.
- A new skill, `lookup`, is paired with `web_search` and `web_fetch`: what each does on its own, how to read a stored copy's date or a page that could not be read, the backups in order when a search misses or a page will not open, and a list of public sources that answer directly as data (each checked the day it was written). The message for a page that could not be read points at it.
- `web_search` tries once more after a rate limit or a server fault.
- A new prompt section, "Doing what people ask": things people make for themselves are made from the real picture or logo, found by the assistant when they have no file; what they tell other people is theirs to decide; work already handed over is not taken back; a no is one sentence, once. The design skill no longer tells the model to decline a team's mark "even for personal use" (with that text in view it held back a finished birthday banner 2 times in 2).
