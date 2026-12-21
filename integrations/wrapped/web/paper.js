// A two-ink field journal. The ridges and hatching are drawn only on resize.
function artwork(canvas, random, w, h, scale) {
  const ctx = canvas.getContext("2d"),
    ink = "#163953",
    copper = "#ac482a";
  ctx.scale(scale, scale);
  const sheet = document.createElement("canvas");
  sheet.width = canvas.width;
  sheet.height = canvas.height;
  const c = sheet.getContext("2d");
  c.scale(scale, scale);
  function line(x, y, u, v) {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.stroke();
  }
  function ring(r) {
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.stroke();
  }
  const r = Math.max(w * 0.43, h * 0.63);
  c.save();
  c.translate(w * 0.5, h * 0.71);
  c.strokeStyle = copper;
  c.lineWidth = 0.7;
  ring(r);
  ring(r - 12);
  for (let i = 0; i < 360; i++) {
    line(r - 12, 0, r - (i % 10 === 0 ? 0 : i % 5 === 0 ? 4 : 9), 0);
    c.rotate(Math.PI / 180);
  }
  c.globalAlpha = 0.6;
  c.setLineDash([2, 4]);
  ring(r + 8);
  c.restore();
  c.strokeStyle = ink;
  for (let i = 0; i < 130; i++) {
    const x = random() * w,
      y = random() * h * 0.72,
      t = random() ** 4 * 6 + 0.85;
    if (Math.abs(x / w - 0.5) < 0.37 && y > h * 0.14 && y < h * 0.64) continue;
    c.lineWidth = random() * 0.8 + 0.3;
    line(x - t * 0.7, y, x + t * 0.7, y);
    line(x, y - t, x, y + t);
  }
  const sx = w * 0.55,
    sy = h * 0.79,
    sr = h * 0.098;
  c.save();
  c.translate(sx, sy);
  c.strokeStyle = copper;
  c.lineWidth = 1.2;
  for (let i = 0; i < 162; i++) {
    line(sr + 4, 0, sr * (1.3 + random() * 0.45), 0);
    c.rotate(Math.PI / 81);
  }
  c.fillStyle = copper;
  c.beginPath();
  c.arc(0, 0, sr, 0, Math.PI * 2);
  c.fill();
  c.restore();
  for (let k = 0; k < 4; k++) {
    const phase = random() * 6,
      ys = [h * 0.72, h * 0.77, h * 0.82, h * 0.855];
    const profile = (x) =>
      ys[k] +
      h *
        (0.04 * Math.sin((x * 6) / w + phase) +
          0.018 * Math.sin((x * 17) / w + phase) +
          0.012 * Math.cos((x * 42) / w) +
          0.006 * Math.sin(x * 0.15 + phase));
    c.beginPath();
    c.moveTo(0, h);
    for (let x = 0; x <= w; x++) c.lineTo(x, profile(x) + random() * 2);
    c.lineTo(w, h);
    c.closePath();
    c.fillStyle = k === 3 ? ink : "#f7efda";
    c.fill();
    c.strokeStyle = ink;
    c.lineWidth = 1.5;
    c.stroke();
    c.save();
    c.clip();
    for (let x = -80; x < w + 80; x += 1.5) {
      const top = profile(x),
        slope = profile(x + 2) - top;
      c.lineWidth = 0.3 + (k + 0.5) * 0.19;
      c.globalAlpha = 0.6 + random() * 0.4;
      line(x, top, x + (k % 2 ? -1 : 1) * (24 + 12 * slope), top + random() * h * 0.11 + h * 0.02);
    }
    c.restore();
  }
  return (pos) => {
    ctx.fillStyle = "#f7efda";
    ctx.fillRect(0, 0, w, h);
    const f = Math.min(1, pos);
    ctx.globalAlpha = 1 - f * 0.84;
    ctx.drawImage(sheet, 0, h * f * 0.18, w, h);
    ctx.globalAlpha = 1;
    if (f) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(34,65,78," + f * 0.08 + ")";
      for (let y = 0; y < h; y += 32) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    }
  };
}
