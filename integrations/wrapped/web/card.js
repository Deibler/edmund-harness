// Render a separate, landscape illustration in the private checker. Only the
// selected drawing and the shape of the year enter the artwork.
(() => {
  const canvas = document.createElement("canvas");
  canvas.hidden = true;
  canvas.id = "link-card";
  canvas.width = 1200;
  canvas.height = 630;
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  const sky = document.body.classList.contains("sky");
  const record = document.body.classList.contains("grooves");
  const scene = JSON.parse($("#scenes").textContent)[Number(document.currentScript.dataset.chapter)];
  const months = [...document.querySelectorAll(".month")].map((m) => Number(m.firstChild.textContent));
  let seed = months.reduce((s, n) => Math.imul(31, s) + n, 1229) >>> 0;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const [warm, cool] = scene.colors;
  if (record) {
    const wash = ctx.createLinearGradient(0, 0, 1200, 630);
    wash.addColorStop(0, "#ffbe60");
    wash.addColorStop(1, "#ef654d");
    ctx.fillStyle = wash;
    ctx.fillRect(0, 0, 1200, 630);
    ctx.fillStyle = "#201c2b";
    ctx.beginPath();
    ctx.arc(600, 315, 516, 0, Math.PI * 2);
    ctx.fill();
    for (let r = 330; r < 514; r += 2) {
      ctx.strokeStyle = random() > 0.38 ? "#fde4ea50" : "#121421";
      ctx.beginPath();
      ctx.arc(600, 315, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = "#ffdc97";
    ctx.beginPath();
    ctx.arc(600, 315, 325, 0, Math.PI * 2);
    ctx.fill();
  } else {
    artwork(canvas, random, 1200, 630, 1)(0);
  }
  const glow = ctx.createRadialGradient(600, 376, 4, 600, 376, 605);
  glow.addColorStop(0, warm + "aa");
  glow.addColorStop(0.68, cool + "36");
  glow.addColorStop(1, cool + "00");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 1200, 630);
  // Each month contributes a point to the orbit, lit by its activity.
  ctx.save();
  ctx.translate(600, 317);
  ctx.rotate(-0.18);
  ctx.strokeStyle = sky ? "#fff2c96b" : "#59351e77";
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.ellipse(0, 0, 480, 211, 0, 0, Math.PI * 2);
  ctx.stroke();
  months.forEach((days, i) => {
    const a = ((i + 0.25) * Math.PI) / 6;
    const x = 480 * Math.cos(a),
      y = 211 * Math.sin(a),
      r = days ? 8 + Math.sqrt(days) * 3 : 3;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(0.18);
    ctx.fillStyle = sky ? "#fff0ba" : record ? "#ff8359" : "#a24827";
    if (sky) {
      ctx.shadowColor = "#ffffcc";
      ctx.shadowBlur = 10;
    }
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.35);
    ctx.quadraticCurveTo(0, 0, r, 0);
    ctx.quadraticCurveTo(0, 0, 0, r * 1.35);
    ctx.quadraticCurveTo(0, 0, -r, 0);
    ctx.quadraticCurveTo(0, 0, 0, -r * 1.35);
    ctx.fill();
    ctx.restore();
  });
  ctx.restore();
  const image = cutout(scene, sky, record, 3);
  const width = record ? 870 : 1100;
  ctx.shadowColor = sky ? "#040f2d99" : "#52251451";
  ctx.shadowOffsetY = 15;
  ctx.shadowBlur = 32;
  ctx.drawImage(image, (1200 - width) / 2, 330 - width * 0.225, width, width * 0.45);
  const pixels = ctx.getImageData(0, 0, 1200, 630);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const grain = (random() - 0.5) * 15;
    for (let j = 0; j < 3; j++) pixels.data[i + j] += grain;
  }
  ctx.putImageData(pixels, 0, 0);
})();
