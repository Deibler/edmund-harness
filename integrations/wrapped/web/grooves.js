// A record cut from the twelve monthly activity totals.
function artwork(canvas, random, w, h, scale) {
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const phone = w <= 760,
    radius = phone ? Math.min(w * 0.4, h * 0.195) : Math.min(w * 0.256, h * 0.386, 440);
  const record = document.createElement("canvas");
  record.width = record.height = Math.ceil((radius + 2) * scale * 2);
  const c = record.getContext("2d");
  c.translate(record.width / 2, record.height / 2);
  c.scale((radius * scale) / 400, (radius * scale) / 400);
  function disc(r, col) {
    c.fillStyle = col;
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.fill();
  }
  function line(r, col, width = 1) {
    c.lineWidth = width;
    c.strokeStyle = col;
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.stroke();
  }
  disc(400, "#1c1820");
  line(396, "#4c3e43", 3);
  const light = c.createConicGradient(0, 0, 0);
  [
    "#252129",
    "#131119",
    "#594c56",
    "#18161a",
    "#252129",
    "#131119",
    "#594c56",
    "#18161a",
    "#252129",
  ].forEach((color, i) => light.addColorStop(i / 8, color));
  disc(385, light);
  const total = Array.from(document.querySelectorAll(".month"), (m) => +m.firstChild.textContent).reduce(
    (s, v) => s + v,
    0,
  );
  let r = 384;
  for (const el of document.querySelectorAll(".month")) {
    const n = Number(el.firstChild.textContent);
    for (let i = 0; i < n; i++) {
      line(r, "rgba(0,0,0," + (0.26 + random() * 0.45) + ")", 0.49);
      r -= 178 / Math.max(1, total);
    }
    r -= 3.5;
    line(r, "#120f16", 2);
  }
  line(149, "#110e17", 7);
  line(144, "#9f8f88", 0.8);
  disc(136, "#ffdb73");
  for (let i = 0; i < 16; i++) {
    c.fillStyle = i % 2 ? "#fc613f" : "#b93124";
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(-23, 132);
    c.quadraticCurveTo(0, 138, 23, 132);
    c.fill();
    c.rotate(Math.PI / 8);
  }
  disc(76, "#ffdb73");
  c.fillStyle = "#24171d";
  c.font = "48px Georgia";
  c.textAlign = "center";
  c.fillText("e", 0, -24);
  c.font = "bold 16px Arial";
  c.fillText(document.querySelector("h1 span").textContent, 0, 44);
  disc(12, "#211c1f");
  disc(8, "#ff8254");
  const swatches = [
    [255, 130, 84],
    [255, 219, 123],
    [255, 176, 120],
    [255, 213, 185],
    [255, 224, 147],
    [251, 153, 108],
  ];
  return (pos) => {
    const i = Math.floor(pos),
      f = pos - i;
    ctx.fillStyle =
      "rgb(" +
      swatches[i].map((a, k) => Math.round(a + (swatches[Math.min(i + 1, 5)][k] - a) * f)).join(",") +
      ")";
    ctx.fillRect(0, 0, w, h);
    const away = Math.min(1, pos),
      mid = Math.abs(pos - 3);
    const x = phone ? w * 0.5 + away * w * 0.65 : w * 0.754 + w * 0.45 * away;
    const y = phone ? h * 0.675 + away * h * 0.36 : h * 0.5 + away * h * 0.27;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(pos * 1.98 - 0.2);
    ctx.globalAlpha = 1 - away * 0.82;
    ctx.drawImage(record, -radius - 2, -radius - 2, radius * 2 + 4, radius * 2 + 4);
    ctx.restore();
    ctx.strokeStyle = "rgba(102,32,21,.28)";
    ctx.lineWidth = 1.4;
    const reach = Math.min(1, mid);
    for (let k = 0; k < 18; k++) {
      ctx.beginPath();
      ctx.arc(-w * 0.22, h * (0.94 - 0.95 * away), w * 0.23 + 6 * k * away, 0, Math.PI * 2);
      ctx.globalAlpha = away * (0.9 - 0.28 * reach);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };
}
