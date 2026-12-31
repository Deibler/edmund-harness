const $ = (selector) => document.querySelector(selector);
const chapters = [...document.querySelectorAll("main section")];
const dots = [...document.querySelectorAll("[data-index]")];
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const music = $("#music"),
  sound = $("#sound"),
  menu = $("#contents");
const track = $("#track"),
  horizon = $("#horizon"),
  art = $("#art");
const words = [
  "Scroll to begin",
  "The project",
  "Insights",
  "A closer look",
  "A candid note",
  "Advice",
  "A letter",
  "Your stats",
  "Replay",
  "",
];
let current = -1,
  frame = 0,
  starts = [],
  end = 0,
  width = 0,
  height = 0;

// One decode, one output stream. Each movement loops on the audio clock.
// The native player remains the destination on phones, including silent mode.
const cueLength = 9.6;
let context,
  output,
  buffer,
  voice,
  pendingCue,
  wantMusic = false,
  useTrack = false;
function soundState(playing) {
  const label = playing ? "Pause music" : "Play music";
  sound.setAttribute("aria-pressed", String(playing));
  sound.setAttribute("aria-label", label);
  $("#sound span").textContent = label;
}
function stopVoice(at, fade) {
  if (!voice) return;
  const old = voice;
  voice = null;
  const level = old.gain.gain;
  const nowLevel = Math.min(1, Math.max(0, (at - old.start) / old.attack));
  level.cancelScheduledValues(at);
  level.setValueAtTime(nowLevel, at);
  level.linearRampToValueAtTime(0, at + fade);
  old.source.stop(at + fade + 0.02);
}
function playCue(index, replay = false) {
  clearTimeout(pendingCue);
  if (!wantMusic || !buffer || index < 0 || (voice?.index === index && !replay))
    return;
  const t = context.currentTime + 0.025;
  const attack = voice ? 0.65 : 0.13;
  stopVoice(t, 0.82);
  const source = context.createBufferSource(),
    gain = context.createGain();
  source.buffer = buffer;
  source.loop = true;
  source.loopStart = index * cueLength;
  source.loopEnd = Math.min(buffer.duration, (index + 1) * cueLength);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(1, t + attack);
  source.connect(gain);
  gain.connect(output);
  source.onended = () => {
    source.disconnect();
    gain.disconnect();
  };
  source.start(t, source.loopStart);
  voice = { source, gain, index, start: t, attack };
  music.dataset.cue = String(index);
}
function changeScore(index) {
  clearTimeout(pendingCue);
  if (wantMusic) pendingCue = setTimeout(() => playCue(index), 260);
}
function pauseScore() {
  wantMusic = false;
  clearTimeout(pendingCue);
  if (voice) stopVoice(context.currentTime, 0.06);
  if (!music.paused) music.pause();
  if (context?.state === "running") context.suspend().catch(() => {});
  soundState(false);
}
function playbackError() {
  pauseScore();
  $("#audio-status").textContent = "Music paused. Tap Play music to retry.";
}
async function playTrack() {
  useTrack = true;
  if (music.srcObject) music.srcObject = null;
  if (context) context.close().catch(() => {});
  context = output = buffer = voice = null;
  music.dataset.mode = "continuous";
  music.load();
  await music.play();
}
async function startScore() {
  wantMusic = true;
  $("#audio-status").textContent = "Starting music…";
  try {
    if (useTrack) {
      await music.play();
      return;
    }
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (
      !Audio ||
      !Audio.prototype.createMediaStreamDestination ||
      !("srcObject" in music)
    ) {
      await playTrack();
      return;
    }
    if (!context) {
      context = new Audio();
      output = context.createMediaStreamDestination();
      music.srcObject = output.stream;
      music.dataset.mode = "mix";
    }
    // Start the element and the context within the initiating tap.
    const playback = Promise.all([context.resume(), music.play()]);
    if (!buffer) {
      const encoded = music.getAttribute("src").split(",")[1];
      const bytes = Uint8Array.fromBase64
        ? Uint8Array.fromBase64(encoded)
        : Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
      const [decoded] = await Promise.all([
        context.decodeAudioData(bytes.buffer),
        playback,
      ]);
      buffer = decoded;
    } else await playback;
    if (wantMusic) playCue(current);
  } catch (error) {
    if (!wantMusic || error.name === "AbortError") return;
    if (useTrack) return playbackError();
    try {
      await playTrack();
    } catch {
      playbackError();
    }
  }
}
music.onplaying = () => {
  if (wantMusic) {
    $("#audio-status").textContent = "";
    soundState(true);
  }
};
music.onpause = () => {
  if (music.paused && wantMusic) pauseScore();
};
music.onerror = playbackError;
sound.onclick = () => {
  if (wantMusic) pauseScore();
  else startScore();
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseScore();
});
window.addEventListener("pagehide", pauseScore);

let introTimer;
function finishIntro() {
  clearTimeout(introTimer);
  document.body.classList.remove("opening");
  $("#skip").hidden = true;
}
function startIntro() {
  if (motion.matches || scrollY > 4 || !$("#scenes")) return;
  $("#prologue").classList.toggle(
    "long",
    $(".first-line blockquote").textContent.length > 39,
  );
  document.body.classList.add("opening");
  $("#skip").hidden = false;
  introTimer = setTimeout(finishIntro, 6400);
}
$("#skip").onclick = finishIntro;
motion.addEventListener("change", finishIntro);

function measure() {
  starts = chapters.map((s) => s.offsetTop);
  end = Math.max(1, document.documentElement.scrollHeight - innerHeight);
  draw();
}
function resize() {
  const w = art.clientWidth,
    h = art.clientHeight;
  // The address bar expands during a swipe. Keep the large canvas and the
  // chapter illustrations cached across those viewport-only changes.
  if (w !== width || Math.abs(h - height) > 160) {
    width = w;
    height = h;
    let seed = 91;
    const random = () =>
      (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    const scale = Math.min(1.6, devicePixelRatio, Math.sqrt(1800000 / (w * h)));
    art.width = horizon.width = Math.ceil(w * scale);
    art.height = horizon.height = Math.ceil(h * scale);
    const paint = artwork(art, random, w, h, scale);
    paint(1);
    horizon.getContext("2d").drawImage(art, 0, 0);
    paint(0);
  }
  measure();
}
function draw() {
  frame = 0;
  const y = Math.max(scrollY, 0);
  if (y > 4 && document.body.classList.contains("opening")) finishIntro();
  let index = starts.length - 1;
  while (index > 0 && starts[index] > y + innerHeight * 0.48) index--;
  if (y >= end - 1) index = starts.length - 1;
  if (index !== current) {
    if (current >= 0) dots[current].removeAttribute("aria-current");
    current = index;
    changeScore(index);
    dots[index].setAttribute("aria-current", "step");
    document.body.dataset.chapter = index;
    $("#position").textContent =
      String(index + 1).padStart(2, "0") +
      " / " +
      String(starts.length).padStart(2, "0");
    $("#next span").textContent = words[index];
    $("#next").hidden = index === starts.length - 1;
  }
  const progress = Math.min(1, y / end);
  track.style.transform = "scaleX(" + progress + ")";
  horizon.style.opacity = motion.matches
    ? Number(index > 0)
    : Math.min(1, y / starts[1]);
}
function go(index) {
  const el = chapters[index];
  if (!el) return;
  finishIntro();
  if (menu.open) menu.close();
  const instant =
    motion.matches ||
    Math.abs(current - index) > 1 ||
    Math.abs(scrollY - starts[index]) > innerHeight * 1.65;
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
  window.scrollTo({
    top: starts[index],
    behavior: instant ? "instant" : "smooth",
  });
  if (instant) draw();
}
$("#menu").onclick = () => {
  finishIntro();
  menu.showModal();
};
$("#dismiss").onclick = () => menu.close();
menu.onclick = (e) => {
  if (e.target !== menu) return;
  const r = menu.getBoundingClientRect();
  if (
    e.clientX < r.left ||
    e.clientX > r.right ||
    e.clientY < r.top ||
    e.clientY > r.bottom
  )
    menu.close();
};
document
  .querySelectorAll("[data-jump]")
  .forEach((b) => (b.onclick = () => go(+b.dataset.jump)));
dots.forEach((d, i) => (d.onclick = () => go(i)));
$(".wordmark").onclick = (e) => {
  e.preventDefault();
  go(0);
};
$("#next").onclick = () => go(current + 1);
$("#restart").onclick = () => {
  go(0);
  playCue(0, true);
  startIntro();
};
addEventListener("keydown", (e) => {
  if (
    e.target.matches?.("input") ||
    $("dialog[open]") ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey
  )
    return;
  const target = {
    ArrowRight: current + 1,
    ArrowLeft: current - 1,
    Home: 0,
    End: chapters.length - 1,
  }[e.key];
  if (target !== undefined) {
    e.preventDefault();
    go(target);
  }
});
addEventListener(
  "scroll",
  () => {
    if (!frame) frame = requestAnimationFrame(draw);
  },
  { passive: true },
);
let timer;
addEventListener("resize", () => {
  clearTimeout(timer);
  timer = setTimeout(resize, 160);
});
motion.addEventListener("change", draw);
// A font that arrives late moves the chapters below its text.
document.fonts.addEventListener("loadingdone", measure);
storyArtwork(chapters);
resize();
startIntro();
new ResizeObserver(measure).observe($("main"));
const entrances = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add("arrived");
        entrances.unobserve(entry.target);
      }
    }
  },
  { rootMargin: "0px 0px -7% 0px" },
);
document
  .querySelectorAll(
    ".content, .scene, article, li, .topics>div, .months, .week",
  )
  .forEach((el) => entrances.observe(el));
const monthInput = $("#browse-month"),
  monthBars = [...document.querySelectorAll(".month")];
function selectMonth() {
  const chosen = monthBars[monthInput.valueAsNumber];
  for (const bar of monthBars)
    bar.toggleAttribute("data-selected", bar === chosen);
  $("#month-readout b").textContent = chosen.dataset.name;
  $("#month-readout span").textContent = chosen.dataset.detail;
  monthInput.setAttribute(
    "aria-valuetext",
    chosen.dataset.name + " · " + chosen.dataset.detail,
  );
}
monthInput.addEventListener("input", selectMonth);
selectMonth();
$("#units").onclick = () => {
  const days = $(".months").classList.toggle("by-days");
  $("#units").firstChild.nodeValue = days ? "Active days " : "Messages ";
  $("#units").setAttribute("aria-pressed", String(days));
  $("#units").setAttribute(
    "aria-label",
    days
      ? "Chart messages instead of active days"
      : "Chart active days instead of messages",
  );
};
// A deliberately separate keepsake. No name, chat excerpts, project or page URL.
$("#save").onclick = () => {
  const card = document.createElement("canvas");
  card.width = 1080;
  card.height = 1350;
  const c = card.getContext("2d");
  const group = document.body.hasAttribute("data-group");
  const wash = c.createLinearGradient(0, 0, 680, 1350);
  wash.addColorStop(0, "#091528");
  wash.addColorStop(0.64, "#203857");
  wash.addColorStop(1, "#0a1a33");
  c.fillStyle = wash;
  c.fillRect(0, 0, 1080, 1350);
  const gold = "#ffda96",
    cream = "#fff7e6";
  const write = (
    str,
    x,
    y,
    size,
    color = cream,
    width = 900,
    font = "Georgia, serif",
  ) => {
    c.fillStyle = color;
    c.font = size + "px " + font;
    c.fillText(str, x, y, width);
  };
  const rule = (y) => {
    c.fillStyle = "#ffedcd50";
    c.fillRect(80, y, 920, 1.5);
  };
  const sans = "system-ui, sans-serif";
  const totals = (id) => $('[data-total="' + id + '"]').textContent;
  write("edmund", 80, 114, 56);
  c.textAlign = "right";
  write($("#stats .kicker").textContent, 1000, 108, 33, gold, 680, sans);
  c.textAlign = "left";
  rule(165);
  write(
    group ? "Our year in numbers" : "My year in numbers",
    80,
    296,
    94,
    cream,
    920,
  );
  const values = [
    ["messages", group ? "Messages to Edmund" : "Messages sent"],
    ["words", "Words written"],
    ["days", "Active days"],
    ["longest", "Longest streak in days"],
    ["weekly", "Messages per week"],
    ["daily", "Per active day"],
  ];
  values.forEach(([id, label], i) => {
    const x = 80 + (i % 2) * 472,
      y = 442 + Math.floor(i / 2) * 160;
    write(totals(id), x, y, 85, gold, 422);
    write(label, x, y + 45, 31, cream, 430, sans);
  });
  rule(865);
  write("Active days by month", 80, 948, 44);
  const max = Math.max(...monthBars.map((m) => Number(m.dataset.days)));
  monthBars.forEach((m, i) => {
    const x = 112 + 77 * i;
    c.fillStyle = Number(m.dataset.days) === max ? gold : "#a6c8eb";
    const h = Math.max(3, (Number(m.dataset.days) / 31) * 155);
    c.fillRect(x - 21, 1190 - h, 42, h);
    c.textAlign = "center";
    write(m.dataset.days, x, 1170 - h, 27, cream, 60, sans);
    write(m.lastChild.textContent, x, 1244, 27, cream, 72, sans);
  });
  const link = document.createElement("a");
  link.href = card.toDataURL();
  link.download = "my-year-with-edmund.png";
  if (window.origin === "null" && location.protocol !== "file:") {
    // Hosted pages have an opaque origin and cannot download files. Give
    // the browser an actual image so Save Image works in the usual menu.
    const dialog = document.createElement("dialog");
    dialog.className = "card-preview";
    dialog.setAttribute("aria-label", "Save stats card");
    const img = document.createElement("img");
    img.alt = "Year in numbers";
    img.src = link.href;
    const note = document.createElement("p");
    note.textContent = "Press and hold or right-click the image to save it.";
    const close = document.createElement("button");
    close.textContent = "Done";
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.append(img, note, close);
    document.body.append(dialog);
    dialog.showModal();
    return;
  }
  link.click();
};
const stills = [...document.querySelectorAll(".stills img")];
let showing = 0;
if ($("#frame"))
  $("#frame").onclick = () => {
    stills[showing].hidden = true;
    showing = (showing + 1) % stills.length;
    stills[showing].hidden = false;
    $(".stills figcaption span").textContent = stills[showing].alt;
    $("#frame").textContent = showing + 1 + " / " + stills.length + " →";
  };
const visibleScenes = new IntersectionObserver((entries) => {
  for (const entry of entries)
    entry.target.classList.toggle("in-view", entry.isIntersecting);
});
document.querySelectorAll(".scene").forEach((el) => visibleScenes.observe(el));
