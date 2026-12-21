import { readFileSync } from "node:fs";
import { join } from "node:path";
import { numbers } from "./numbers.ts";
import type { Scene } from "./scenes.ts";
import { type Page, type Story, chapterOrder } from "./story.ts";

// A run may take several minutes. Pin the player and template together so
// a deployment during illustration cannot mix two different page versions.
const assets = new Map(
  [
    "reader.css",
    "reader.js",
    "scenes.js",
    "card.js",
    "probe.js",
    "review.html",
    "sky.js",
    "paper.js",
    "grooves.js",
  ].map((file) => [file, readFileSync(join(import.meta.dir, "../web", file), "utf8")]),
);
const web = (file: string) => assets.get(file)!;
const score = readFileSync(join(import.meta.dir, "../web/score.mp3")).toString("base64");
const text = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const date = (day: string, short = false) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: short ? "short" : "long",
    day: "numeric",
  });
export const themes = { sky: "Night sky", grooves: "On repeat", paper: "Field notes" };
export type Theme = keyof typeof themes;

const icons = {
  weather:
    '<path d="M9 26a6 6 0 0 1 0-12 8 8 0 0 1 16 1 5 5 0 1 1 0 10H8m3 5-1 2m8-2-1 2m8-2-1 2M27 2v3m6 2-2 2M37 14h-3"/>',
  kitchen:
    '<path d="M4 20h32q0 8-11 12H15Q4 28 4 20Zm6-5c5-4-5-6 1-10m8 10c6-6-5-7 1-12m7 12 6-11m-6 28H13"/>',
  maker:
    '<path d="m20 3 15 8v17l-15 9-15-9V11Zm-15 8 15 9 15-9M20 20v17M12 7l15 9v8M5 23l15 9 15-9"/>',
  music:
    '<path d="M14 28V8l18-4v20M14 14l18-4"/><ellipse cx="9" cy="30" rx="5" ry="4"/><ellipse cx="27" cy="26" rx="5" ry="4"/>',
  book: '<path d="M4 7q8-2 16 3 8-5 16-3v25q-8-2-16 3-8-5-16-3ZM20 10v25"/>',
  outdoors: '<path d="m2 33 13-25 13 25H2m18-15 6-8 12 23H27M10 18l5 3 5-3"/>',
  star: '<path d="M20 2Q21 19 38 20Q21 21 20 38Q19 21 2 20Q19 19 20 2Z"/>',
};
const svg = (path: string) =>
  `<svg viewBox="0 0 40 40" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const diamond = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5C12.9 6.6 17.4 11.1 22.5 12 17.4 12.9 12.9 17.4 12 22.5 11.1 17.4 6.6 12.9 1.5 12 6.6 11.1 11.1 6.6 12 1.5Z"/></svg>`;

export type Frame = { description: string; source: string };
// Use a small vocabulary of animated details. Do not embed private art
// directions or let the model provide styles, scripts, URLs or selectors.
function detail(subject: string) {
  if (/cloud|fog|mist/i.test(subject)) return "cloud";
  if (/meteor|shooting star|comet/i.test(subject)) return "streak";
  if (/firefl|glowworm/i.test(subject)) return "firefly";
  if (/soup|broth|warm (tea|coffee)|steaming|kettle/i.test(subject)) return "steam";
  if (/music|piano|melody/i.test(subject)) return "music";
  return "glint";
}
export function render(p: Page, theme: Theme, frames: Frame[] = [], scenes: Scene[] = []) {
  const { name, year, opening, project, closing } = p;
  const possessive = p.group ? "Our" : name.toLowerCase() === "you" ? "Your" : `${text(name)}’s`;
  const title = `${possessive} ${year}`;
  const labels = [
    "The beginning",
    "The little things",
    text(project.name),
    "Insights",
    p.group ? "What you may not know about yourselves" : "What you may not know about yourself",
    "Something no one else will tell you",
    `Advice for ${year + 1}`,
    `A note for ${year + 1}`,
    "Your stats",
    "Replay",
  ];
  const links = (menu: boolean) =>
    labels
      .slice(0, menu ? labels.length : -1)
      .map(
        (label, i) =>
          `<button ${menu ? "data-index" : "data-jump"}="${i}"><span>${String(i + 1).padStart(2, "0")}</span>${label}${svg('<path d="M5 20h30M23 8l12 12-12 12" stroke-width="2.5"/>')}</button>`,
      )
      .join("");
  const reflection = (id: "unseen" | "candid" | "advice", label: string) => {
    const item = p[id];
    return `<section id="${id}" aria-label="${label}">
      <div class="content reflection">
        <p class="kicker">${label}</p>
        <h2>${text(item.title)}</h2>
        <p class="thought">${text(item.body)}</p>
        <div class="flourish">${diamond}</div>
        <p class="turn">${text(item.turn)}</p>
      </div>
    </section>`;
  };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title} · Edmund</title><style>${web("reader.css")}</style></head>
<body class="${theme}${scenes.length ? " illustrated" : ""}" data-chapter="0" ${p.group ? "data-group" : ""}>
<canvas id="art" aria-hidden="true"></canvas><canvas id="horizon" aria-hidden="true"></canvas>
<div class="air" aria-hidden="true">${diamond.repeat(5)}</div>
<header><a class="wordmark" href="#cover" aria-label="Edmund, back to cover">edmund${diamond}</a>
<button type="button" id="sound" aria-pressed="false" aria-label="Play music"><i aria-hidden="true"><b></b><b></b><b></b><b></b><b></b></i><span>Play music</span></button></header>
<audio id="music" preload="none" loop playsinline src="data:audio/mpeg;base64,${score}"></audio>
<div role="status" id="audio-status"></div>
<div id="prologue" aria-hidden="true">
  <div class="projection"></div>
  <div class="first-line"><span>${date(opening.date)}, ${year}</span><blockquote>“${text(opening.text)}”</blockquote></div>
</div>
<button type="button" id="skip" hidden>Skip intro</button>
<main>
<section id="cover" aria-label="The beginning">
  <div class="content cover">
    <div class="kicker"><b></b>${p.group ? "Our group chat with Edmund" : "A year with Edmund"}<b></b></div>
    <h1>${possessive} <span>${year}</span></h1>
    <blockquote>“${text(opening.text)}”</blockquote>
    <p class="caption">${date(opening.date)}<span>·</span>${text(opening.caption)}</p>
    <p class="setting">${text(opening.context)}</p>
  </div>
</section>
<section id="details" aria-label="Recurring themes">
  <div class="content split">
    <div><p class="kicker">${p.greeting ? `“${text(p.greeting)}” · ${p.greetingCount} times` : "The little things"}</p><h2>${text(p.connection.title)}</h2>
      <p class="lead">${text(p.connection.thought)}</p>

    </div>
    <div class="topics">${p.topics.map((t) => `<div>${svg(icons[t.icon])}<div><strong>${text(t.title)}</strong><p>${text(t.line)}</p></div></div>`).join("")}</div>
  </div>
</section>
<section id="project" aria-label="One project up close">
  <div class="content sequence">
    <div class="project-name"><p class="kicker">${text(project.name)}</p><h2>${text(project.title)}</h2>
    ${
      frames.length
        ? `<figure class="stills">${frames.map(({ source, description }, i) => `<img ${i ? "hidden" : ""} src="data:image/jpeg;base64,${source}" alt="${text(description)}">`).join("")}
      <figcaption><span>${text(frames[0]!.description)}</span>
      ${frames.length > 1 ? `<button id="frame" aria-label="Next project image">1 / ${frames.length} →</button>` : ""}</figcaption></figure>`
        : ""
    }
    </div>
    <ol class="shots">${project.events
      .map(
        (e) => `<li>
      <div class="still"><time datetime="${e.date}">${date(e.date, true)}</time></div>
      <div><p>${text(e.text)}</p>${e.excerpt ? `<blockquote>“${text(e.excerpt)}”</blockquote>` : ""}</div></li>`,
      )
      .join("")}</ol>
    <p class="meaning">${text(project.meaning)}</p>
  </div>
</section>
<section id="insights" aria-label="Insights">
  <div class="content insights">
    <p class="kicker">${p.group ? "What I noticed in this chat" : "What I noticed about you"}</p>
    <h2>Insights</h2>
    <div class="patterns">${p.insights
      .map(
        (item) => `<article>
      <div class="range">${item.dates.map((d) => date(d, true).replace(" ", "\u00a0")).join(" · ")}</div>
      <strong>${text(item.title)}</strong><p>${text(item.body)}</p>
    </article>`,
      )
      .join("")}</div>
  </div>
</section>
${reflection("unseen", labels[4]!)}
${reflection("candid", labels[5]!)}
${reflection("advice", labels[6]!)}
<section id="letter" aria-label="A note for next year">
  <div class="content letter">
    <p class="kicker">${text(closing.caption)}</p>
    <h2>“${text(closing.text)}”</h2>
    <div class="caption">${date(closing.date)}<span>·</span>${year}</div>
    <p class="note">${text(closing.note)}</p>
    <p>${text(closing.wish)}</p>
    <div class="signature">Edmund${diamond}</div>
    <small>${p.group ? "For all of you" : `For ${text(name)}`} · Through ${date(p.through)}, ${year}</small>
  </div>
</section>
${numbers(p, diamond, text(p.greeting ?? ""))}
<section id="replay" aria-label="Replay"><div class="content replay">
  <p class="kicker">${title}</p><h2>${text(closing.refrain)}</h2>
  <button id="restart">Replay from the start ${svg('<path d="M6 17a14 14 0 1 1 1 12M6 5v12h12" stroke-width="2.5"/>')}</button>
  <div class="jump">${links(false)}</div>
  <figure class="portrait"><div class="flourish">${diamond}</div><blockquote>“${text(p.portrait)}”</blockquote><figcaption>Edmund · ${p.group ? "For all of you" : name.toLowerCase() === "you" ? "For you" : `For ${text(name)}`}</figcaption></figure>
</div></section>
</main>
<dialog id="contents" aria-label="Chapters">
<div><strong>${title}</strong><button id="dismiss" aria-label="Close chapters">Close</button></div>
<nav class="jump" aria-label="Chapters">${links(true)}</nav>
</dialog>
<footer>
<button id="menu" aria-haspopup="dialog" aria-controls="contents">${svg('<path d="M7 11h26M7 20h26M7 29h26" stroke-width="2.5"/>')}Chapters</button>
<span id="position" aria-label="Chapter">01 / 10</span>
<button type="button" id="next"><span>Scroll to begin</span>${svg('<path d="M20 5v29M8 22l12 12 12-12" stroke-width="2.4"/>')}</button>
<div id="track" aria-hidden="true"></div>
</footer>
<script>${web(`${theme}.js`)}</script>
${scenes.length ? `<script type="application/json" id="scenes">${JSON.stringify(scenes.map(({ colors, shapes, subject }) => ({ colors, shapes, detail: detail(subject) }))).replaceAll("<", "\\u003c")}</script>` : ""}
<script>${web("scenes.js")}</script>
<script>${web("reader.js")}</script>
</body></html>`;
}

export function operatorPage(
  p: Page,
  story: Story,
  recent: number,
  window: number,
  illustrated = true,
) {
  const card = linkText(story, p.year, p.group);
  return web("review.html")
    .replace(
      "One direct conversation. They wrote",
      p.group ? "One group chat. Members mentioned Edmund" : "One direct conversation. They wrote",
    )
    .replace("{{person}}", () => text(p.name))
    .replace("{{invite}}", () => text(story.invitation))
    .replace("{{card}}", () =>
      illustrated
        ? `<figure><img id="og" src="sky.jpg" alt="${text(card.alt)}"><figcaption><strong>${text(card.title)}</strong><br>${text(card.description)}</figcaption></figure>`
        : "",
    )
    .replace("{{year}}", String(p.year))
    .replace("{{active}}", String(recent))
    .replace("{{window}}", String(window));
}

/** Exercise every scene in Chrome. No test script goes on the page. */
export function withPlaybackCheck(html: string, preview: Story["preview"]) {
  const chapter = chapterOrder.indexOf(preview.chapter);
  return html.replace(
    "</body>",
    () =>
      `<script data-chapter="${chapter}">${web("card.js")}</script><script>${web("probe.js")}</script></body>`,
  );
}

export function linkText(story: Story, year: number, group: boolean) {
  const firstName = story.name.trim().split(/\s+/)[0]!;
  const audience = group ? "Our" : firstName.toLowerCase() === "you" ? "Your" : `${firstName}’s`;
  return {
    title: `${audience} ${year} · ${story.preview.hook}`,
    description: story.preview.description,
    alt: story.preview.alt,
  };
}
