# How `web_fetch` reads a page

For when a result looks odd, or you need to know what was and was not tried.

## The order

1. **The site itself**, with a plain request that says it is a page reader.
   Most pages answer here in about half a second.
2. **A browser on this Mac** (`safari` in the log), when the site refuses, or
   gives under 300 characters of text. A real browser engine with nothing on
   screen, no logins, and nothing kept between pages. Usually 3 to 8 seconds,
   at most about 25. A site that needed it is remembered for two weeks and
   opened there straight away.
3. **A stored copy**, when neither gives the page. The newest in the Wayback
   Machine (`archive`), with its date. Where there is none, the text a search
   engine's index (`index`) kept of that exact page: often only part of it,
   and with no date.

A page that is gone (404, 410) is reported gone, and nothing else is asked.
The archive may still have it: ask it yourself with
`https://web.archive.org/web/<YYYYMMDD>/<address>`.

## What it never does

- Solve a CAPTCHA or a "press and hold". A page that still shows one after
  every reader is reported as not read.
- Use anyone's login. A page behind a sign-in comes back as its sign-in
  page, or not at all. That is a job for the Chrome tools.
- Reach this machine or the home network. Those addresses are refused, in
  a redirect too.
- Hand the archive an address that carries a key or a token.

## Reading the `COULD NOT READ` line

The brackets list each attempt in order, for example:

    (the site: HTTP 403; safari: refused too ("Just a moment..."); archive: nothing)

- `HTTP 403`, `429`, `503`: the site turned the request away.
- `refused too ("…")`: that reader was shown a wall with that title.
- `only N characters`: it got a page with almost nothing on it.
- `nothing`: it had no page (for the archive: no stored copy).
- `no answer in N s`: it ran out of time.

All of them failing usually means the site is strict about who it answers,
not that the address is wrong. An address that is wrong says `HTTP 404`.

## Sites that are often strict

Big shops, job boards, some local news sites and some forums change what
they allow from day to day. The same address can open in the morning and
not at night. If one will not open, the product, the listing or the story
is nearly always on another site as well: go there before trying again.

## PDFs and data

A PDF comes back as its text, tables flattened. JSON and feeds come back
as they are. For a long one raise `max_chars` (default 40,000, up to
100,000), or read it in the sandbox with the shell.
