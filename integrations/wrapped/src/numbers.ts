import type { Page } from "./story.ts";

const monthNames =
  "January February March April May June July August September October November December".split(
    " ",
  );
const weekdays = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split(" ");
const number = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 1 });
const count = (n: number, unit: string) => `${number(n)} ${unit}${n === 1 ? "" : "s"}`;
const hour = (h: number) => `${h % 12 || 12} ${h % 24 >= 12 ? "PM" : "AM"}`;
const key = (title: string) => `<p class="stat-heading">${title}</p>`;
const metric = (label: string, value: number, tag: string) =>
  `<div><dt>${label}</dt><dd data-total="${tag}">${number(value)}</dd></div>`;
const percent = (part: number, total: number) => Math.round((100 * part) / total);
const date = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

function monthly(p: Page) {
  const { months, peakMonth } = p.stats;
  const max = Math.max(...months);
  const bars = months.map((n, i) => {
    const days = p.months[i]!;
    const label = monthNames[i]!;
    const detail = `${count(n, "message")} · ${count(days, "active day")}${days ? ` · ${number(n / days)} per active day` : ""}`;
    return `<div class="month" data-days="${days}" data-total="${n}" data-name="${label}" data-detail="${detail}" style="--month:${i};--level:${n / max};--activity:${days / 31}"${i === peakMonth ? ' data-selected=""' : ""}><span hidden>${days}</span><i></i><span>${label.slice(0, 3)}</span></div>`;
  });
  return `<figure class="calendar">
    <div class="plot-head">${key("Month by month")}<button type="button" id="units" aria-label="Chart active days instead of messages" aria-pressed="false">Messages <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 5h13l-3-3M15 11H2l3 3" stroke="currentColor" fill="none" stroke-width="1.5"/></svg></button></div>
    <div class="scrub"><div class="months" aria-hidden="true">${bars.join("")}</div>
    <input type="range" id="browse-month" min="0" max="11" step="1" value="${peakMonth}" aria-label="Explore months" aria-describedby="month-readout"></div>
    <figcaption id="month-readout"><b>${monthNames[peakMonth]}</b><span></span></figcaption>
    <p class="source">Slide across the bars to explore each month.</p>
  </figure>`;
}

function clock(p: Page) {
  const { hours, peakHour } = p.stats;
  const max = hours[peakHour]!;
  const rays = hours
    .map(
      (v, i) =>
        `<g transform="rotate(${i * 15} 88 88)"><path class="hour-guide" d="M88 35V6"/><path opacity="${i === peakHour ? 1 : 0.34 + (0.5 * v) / max}" d="M88 35V${(35 - (29 * v) / max).toFixed(1)}"/></g>`,
    )
    .join("");
  const labels = hours.map((v, i) => `${hour(i)} ${v}`).join(", ");
  return `<div class="clock-chart">
    <div class="dial"><svg viewBox="0 0 176 176" role="img" aria-label="Messages by hour, clockwise from midnight. ${labels}" fill="none" stroke="currentColor" stroke-width="10">${rays}</svg><div><b>${hour(peakHour)}</b><span>Peak hour</span></div></div>
    <div class="dayparts">${["Overnight", "Morning", "Afternoon", "Evening"]
      .map((label, i) => {
        const total = hours.slice(i * 6, i * 6 + 6).reduce((a, b) => a + b, 0);
        return `<div><span>${label}<small>${hour(i * 6)} – ${hour(i * 6 + 6)}</small></span><b>${percent(total, p.messages)}%</b></div>`;
      })
      .join("")}</div>
  </div>`;
}

export function numbers(p: Page, diamond: string, greeting: string) {
  const s = p.stats;
  const streak =
    s.longest === 1 ? date(s.streakStart) : `${date(s.streakStart)} – ${date(s.streakEnd)}`;
  const since = `${date(p.first)} – ${date(p.through)}, ${p.year}`;
  const share = percent(p.days, s.windowDays);
  const group = p.group;
  return `<section id="stats" aria-label="Your stats"><div class="content stats">
    <p class="kicker">${since}</p>
    <h2>${group ? "Our" : "Your"} year in numbers</h2>
    <p class="interval">${date(p.opening.date)} ${diamond} ${count(p.closing.elapsedDays, "day")} between those two messages ${diamond} ${date(p.closing.date)}</p>
    <div class="tally"><div class="big-count"><strong data-total="messages">${number(p.messages)}</strong><span>${group ? "Messages to Edmund" : "Messages you sent"}</span></div>
    <div class="participation"><svg viewBox="0 0 112 112" aria-hidden="true"><circle cx="56" cy="56" r="50" /><circle pathLength="100" cx="56" cy="56" r="50" stroke-dasharray="${(100 * p.days) / s.windowDays} 100" /></svg><div><b>${share}%</b><span>of days</span></div></div></div>
    <dl class="totals">${metric("Active days", p.days, "days")}${metric("Words sent", s.words, "words")}${metric("Days in a row", p.longest, "longest")}${metric("Active months", p.months.filter(Boolean).length, "months")}</dl>
    ${monthly(p)}
    <div class="stat-spread"><div>
      ${key("On average")}
      <dl class="rates">${metric("Messages per week", s.messagesPerWeek, "weekly")}${metric("Active days per week", s.daysPerWeek, "frequency")}${metric("Messages per active day", s.messagesPerDay, "daily")}${metric("Words per message", s.wordsPerMessage, "length")}</dl>
      <p class="source">Weekly rates include quiet days across ${count(s.windowDays, "day")} from the first recorded message through ${date(p.through)}.</p>
    </div><div>
      ${key("Days to remember")}
      <div class="records">
        <div><span>Busiest month<b>${monthNames[s.peakMonth]}</b></span>${count(s.months[s.peakMonth]!, "message")}</div>
        <div><span>Busiest day<b>${date(s.peakDay)}</b></span>${count(s.peakCount, "message")}</div>
        <div><span>Longest streak<b>${streak}</b></span>${count(s.longest, "day")}</div>
      </div>
    </div></div>
    <div class="stat-spread"><div>
      ${key("Across the week")}
      <figure class="week"><div>${s.weekdays.map((n, i) => `<div style="--level:${n / s.weekdays[s.peakWeekday]!}" ${i === s.peakWeekday ? 'data-selected=""' : ""}><span>${number(n)}</span><i></i>${weekdays[i]!.slice(0, 3)}</div>`).join("")}</div>
      <figcaption>${weekdays[s.peakWeekday]} led with ${count(s.weekdays[s.peakWeekday]!, "message")}. Weekends accounted for ${percent(s.weekdays[5]! + s.weekdays[6]!, p.messages)}% of the total.</figcaption></figure>
    </div><div>
      ${key("Around the clock")}
      ${clock(p)}
      <p class="source">${count(s.hours[s.peakHour]!, "message")} between ${hour(s.peakHour)} and ${hour(s.peakHour + 1)} Eastern. The dial starts at midnight.</p>
    </div></div>
    <div class="writing">
      ${key("In words")}
      <p>${count(s.questions, "message")} had a question mark. The median on an active day was ${count(s.median, "message")}.${greeting ? ` ${count(p.greetingCount, "message")} said just “${greeting}”.` : ""}</p>
    </div>
    <p class="source method">${p.sms ? "Based on available SMS history. " : ""}${group ? "Only messages mentioning Edmund in this group are counted." : "Counts cover direct texts to Edmund. Reactions, attachments without text and group messages are excluded."} Dates follow Eastern time. Ties show the first peak.</p>
    <button class="outline" id="save">Save stats card</button>
  </div></section>`;
}
