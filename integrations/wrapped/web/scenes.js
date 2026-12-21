// Tile a seeded fiber texture once. Shadows and rim light stay on the
// rasterized cutouts so a scroll only moves already painted layers.
let fiberTile;
function paperTile() {
  if (fiberTile) return fiberTile;
  const tile = document.createElement("canvas");
  tile.width = tile.height = 192;
  const ctx = tile.getContext("2d");
  const pixels = ctx.createImageData(192, 192);
  let seed = 1821;
  const random = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < pixels.data.length; i += 4) {
    const light = random() > 0.48;
    pixels.data[i] = light ? 255 : 12;
    pixels.data[i + 1] = light ? 238 : 9;
    pixels.data[i + 2] = light ? 218 : 40;
    pixels.data[i + 3] = random() ** 2 * 40;
  }
  ctx.putImageData(pixels, 0, 0);
  ctx.lineWidth = 0.6;
  for (let i = 0; i < 900; i++) {
    ctx.strokeStyle = random() > 0.5 ? "#fff8d318" : "#08072515";
    const x = random() * 192,
      y = random() * 192;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + random() * 7, y + random() * 3 - 1.5);
    ctx.stroke();
  }
  fiberTile = tile;
  return tile;
}
function embellish(parent, detail) {
  const el = document.createElement("div");
  el.className = "flourish-light " + detail;
  for (let n = 0; n < 3; n++) {
    const particle = document.createElement("i");
    particle.style.setProperty("--particle", n);
    el.append(particle);
  }
  parent.append(el);
}
function cutout({ colors, shapes }, sky, record, factor, shadow = true) {
  const image = document.createElement("canvas");
  image.width = 400 * factor;
  image.height = 180 * factor;
  const c = image.getContext("2d");
  c.scale(factor, factor);
  c.lineJoin = "round";
  c.lineCap = "round";
  const ink = sky ? "#070e21" : record ? "#321a28" : "#102f49";
  const palette = [
    ink,
    ink,
    sky ? "#374968" : "#54728a",
    ...colors,
    "#ffc46c",
    "#fff1ce",
  ];
  if (shadow) {
    c.fillStyle = sky ? "#02091e78" : "#34222826";
    c.beginPath();
    c.ellipse(200, 158, 147, 10, 0, 0, Math.PI * 2);
    c.fill();
  }
  for (const [index, d] of shapes) {
    const path = new Path2D(d);
    if (index) {
      const color = palette[index];
      c.save();
      const luminous = index === 5;
      c.shadowColor = luminous ? "#ffc158b0" : "#02082488";
      c.shadowBlur = factor * (luminous ? 7 : 3.5);
      c.shadowOffsetY = luminous ? 0 : factor * 1.9;
      c.shadowOffsetX = luminous ? 0 : factor * 0.8;
      c.fillStyle = color;
      c.fill(path);
      c.restore();
      const glaze = c.createLinearGradient(0, 13, 50, 174);
      glaze.addColorStop(0, "#fff1d55e");
      glaze.addColorStop(0.6, "#fff0bc00");
      glaze.addColorStop(1, "#06082a68");
      c.fillStyle = glaze;
      c.fill(path);
    }
    const edge = c.createLinearGradient(0, 12, 45, 168);
    edge.addColorStop(0, "#fff9dcaa");
    edge.addColorStop(0.5, "#fff2c95a");
    edge.addColorStop(1, "#1b142a73");
    c.strokeStyle = index ? (sky ? edge : ink + "a0") : ink;
    c.lineWidth = index ? (sky ? 0.65 : 1.05) : 1.9;
    c.stroke(path);
  }
  c.globalCompositeOperation = "source-atop";
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = c.createPattern(paperTile(), "repeat");
  c.fillRect(0, 0, image.width, image.height);
  return image;
}
// Illustrations travel with their chapters. Each paper layer is rasterized
// once, then the compositor moves it without repainting the entire sky.
function storyArtwork(sections) {
  const source = document.getElementById("scenes");
  if (!source) return;
  const sky = document.body.classList.contains("sky");
  const record = document.body.classList.contains("grooves");
  const artwork = JSON.parse(source.textContent);
  const stills = document.querySelectorAll(".still");
  artwork.slice(sections.length).forEach((image, i) => {
    const canvas = cutout(image, sky, record, 1.5, false);
    canvas.setAttribute("aria-hidden", "true");
    stills[i].append(canvas);
  });
  artwork.slice(0, sections.length).forEach(({ colors, shapes }, i) => {
    const section = sections[i];
    section.style.setProperty("--warm", colors[0]);
    section.style.setProperty("--cool", colors[1]);
    const scene = document.createElement("div");
    scene.className = "scene";
    scene.setAttribute("aria-hidden", "true");
    const count = Math.ceil(shapes.length / 3);
    for (let j = 0; j < shapes.length; j += count) {
      const layer = cutout(
        { colors, shapes: shapes.slice(j, j + count) },
        sky,
        record,
        Math.min(2, devicePixelRatio),
        j === 0,
      );
      scene.append(layer);
      if (i === 0) {
        const projection = cutout(
          { colors, shapes: shapes.slice(j, j + count) },
          sky,
          record,
          3,
          false,
        );
        document.querySelector(".projection").append(projection);
      }
    }
    embellish(scene, artwork[i].detail);
    if (i === 0)
      embellish(document.querySelector(".projection"), artwork[i].detail);
    section.append(scene);
  });
}
