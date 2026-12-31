// Run the actual controls under the recipient sandbox before releasing a page.
(() => {
  if (
    chapters.length !== 10 ||
    document.querySelectorAll(".still canvas").length !== 4 ||
    !document.querySelector(".projection canvas") ||
    !document.querySelector("#replay .portrait blockquote")?.textContent ||
    dots.length !== chapters.length ||
    !music.loop ||
    !music.getAttribute("src")?.startsWith("data:audio/mpeg;base64,")
  )
    throw new Error("Incomplete Wrapped player.");
  const sample = document.createElement("canvas");
  sample.width = 72;
  sample.height = 32;
  const ctx = sample.getContext("2d"),
    backgrounds = new Set();
  // A font may have arrived since the page measured itself, and the page hears
  // of it only once this script is done.
  measure();
  for (const [i, section] of chapters.entries()) {
    dots[i].click();
    window.scrollTo({ top: starts[i], behavior: "instant" });
    draw();
    const r = section.getBoundingClientRect();
    const image = section.querySelector(".scene");
    if (
      current !== i ||
      !image ||
      !r.height ||
      Math.abs(r.top) > 2 ||
      document.documentElement.scrollWidth > innerWidth ||
      section.querySelector(".content").offsetHeight >
        innerHeight *
          (section.id === "stats"
            ? 3.1
            : section.id === "project"
              ? 1.75
              : section.id === "insights"
                ? 1.6
                : 1.24)
    )
      throw new Error("Check phone layout at chapter " + (i + 1));
    ctx.clearRect(0, 0, sample.width, sample.height);
    for (const layer of image.querySelectorAll("canvas"))
      ctx.drawImage(layer, 0, 0, sample.width, sample.height);
    backgrounds.add(sample.toDataURL());
  }
  if (backgrounds.size !== chapters.length)
    throw new Error("Two chapters have the same illustration.");
  document.getElementById("restart").click();
  if (current !== 0)
    throw new Error("Replay did not return to the first chapter.");
})();
