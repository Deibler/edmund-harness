# Brand

Paper and ink. The portal and dashboard share one palette and two typefaces.

| Role | Value |
|---|---|
| Ink | `#14213D` |
| Copper accent | `#B8651B` |
| Paper | cream |
| Muted text | slate |
| Serif | Newsreader, for headings and the logo |
| Sans | Hanken Grotesk, for everything else |

The portal is light only; the chat website has a dark theme of its own. Both take
every colour from `dashboard/user-web/src/theme.css`. No emoji anywhere in the
UI; use text labels or CSS icons. Errors are said in words, never in red. Both
typefaces are served from `dashboard/user-web/src/fonts/`.

## The logo

The lowercase name with a slender four-point star at the top of the d. Flat,
two colours, no gradient. On a dark ground the letters are paper and the star
stays amber.

| File | What it is |
|---|---|
| `logo.svg` | the wordmark, the master |
| `icon.svg` | the e and the star on ink, for tabs and home screens |
| `logo.png`, `logo-small.png` | the same two as pictures, 2400 and 1024 wide |
| `card.jpg`, `card-open.jpg` | what a link to the website is shown with, 1200 by 630 |
| `dashboard/user-web/src/components/wordmark-cuts.ts` | its outlines for the web pages |

The letters are Newsreader (SIL Open Font License) turned into outlines, so
nobody needs the font. There are two cuts: optical size 72, weight 400 from
about 28 px tall, and optical size 24, weight 440 with a larger star below that.
Redraw both, and both pictures, when either changes.

## The link pictures

These two are the website itself: its cloth, its glass and its letters, laid out in
`dashboard/user-web/src/card/`. To draw them again, run `bunx vite` in
`dashboard/user-web`, open `/portal/card.html` (and `/portal/card.html?open`, for
the link Edmund sends) in a window of 640 by 336 at 1.875 dots to the pixel, and
take a picture. The cloth falls differently every time, so reload until the
letters have a quiet stretch behind them. Save them as JPEG, well under 300 KB:
some apps show no picture over that. The words beside them are in
`dashboard/server/link-preview.ts`.

A link to a job has a picture of its own, the same page with the job's title and
its team (`card/JobCard.tsx`). `src/agents/job-card.ts` takes it as the job
starts, from the build, so `card.html` is part of the site's build.
