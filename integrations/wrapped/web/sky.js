// Paint one landscape at device resolution. Only the short meteor trail,
// the framing and the light change with scroll.
function artwork(canvas, random, w, h, scale) {
  const ctx = canvas.getContext("2d");
  const sky = document.createElement("canvas"),
    W = (sky.width = canvas.width),
    H = (sky.height = canvas.height);
  const c = sky.getContext("2d");
  const size = 256,
    field = Float32Array.from({ length: size * size }, random);
  function noise(x, y) {
    const a = Math.floor(x),
      b = Math.floor(y);
    let u = x - a,
      v = y - b;
    u *= u * (3 - 2 * u);
    v *= v * (3 - 2 * v);
    const i = a & 255,
      j = (a + 1) & 255,
      k = (b & 255) * size,
      l = ((b + 1) & 255) * size;
    return (
      (field[k + i] * (1 - u) + field[k + j] * u) * (1 - v) +
      (field[l + i] * (1 - u) + field[l + j] * u) * v
    );
  }
  const stops = [
    [0, 4, 12, 32],
    [0.23, 12, 30, 61],
    [0.46, 29, 57, 96],
    [0.58, 65, 89, 138],
    [0.65, 139, 124, 164],
    [0.71, 233, 157, 145],
    [0.765, 255, 204, 139],
    [1, 252, 194, 134],
  ];
  const image = c.createImageData(W, H),
    data = image.data;
  for (let y = 0; y < H; y++) {
    const t = y / H;
    const j = stops.findIndex((s) => s[0] > t),
      a = stops[j - 1],
      b = stops[j],
      blend = (t - a[0]) / (b[0] - a[0]);
    const r = a[1] + blend * (b[1] - a[1]),
      g = a[2] + blend * (b[2] - a[2]),
      blue = a[3] + blend * (b[3] - a[3]);
    for (let x = 0; x < W; x++) {
      const u = x / W;
      let f = 0;
      for (let s = 1; s < 110; s *= 2)
        f += (noise(((x * s) / H) * 3 + 12, t * s * 3) - 0.5) / Math.sqrt(s);
      const d = u - 0.04 - t * 0.45 + 0.08 * f;
      const mist = Math.max(0, 1 - 2 * Math.abs(d)) ** 5;
      const light = Math.max(0, (f + 0.45) * mist) * Math.max(0, 1 - t) * 52;
      const dusk = 38 * Math.max(0, 1 - Math.abs(t - 0.7) * 10) * (1 - Math.abs(u - 0.65) * 2.2);
      const grain = (random() - 0.5) * 9 + f * 6 - 30 * (u - 0.5) ** 2;
      const n = (y * W + x) * 4;
      data[n] = r + light * 0.86 + grain + dusk;
      data[n + 1] = g + light + grain + dusk * 0.75;
      data[n + 2] = blue + light * 1.46 + grain + dusk * 0.39;
      data[n + 3] = 255;
    }
  }
  c.putImageData(image, 0, 0);
  c.scale(scale, scale);
  function glow(x, y, r, color) {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, "rgba(224,238,255,0)");
    c.fillStyle = g;
    c.fillRect(x - r, y - r, r * 2, r * 2);
  }
  function star(x, y, s, alpha) {
    c.globalAlpha = alpha;
    if (s > 1.25) glow(x, y, s * 6, "#bfdfff55");
    c.fillStyle = random() > 0.19 ? "#ecf6ff" : "#ffdbac";
    c.beginPath();
    c.arc(x, y, s, 0, Math.PI * 2);
    c.fill();
    if (s > 1.6) {
      c.beginPath();
      c.moveTo(x, y - 5 * s);
      c.quadraticCurveTo(x + 0.2 * s, y - 0.2 * s, x + s * 3.8, y);
      c.quadraticCurveTo(x + 0.15 * s, y + 0.15 * s, x, y + 5 * s);
      c.quadraticCurveTo(x - 0.2 * s, y + 0.2 * s, x - 3.8 * s, y);
      c.quadraticCurveTo(x - 0.2 * s, y - 0.2 * s, x, y - 5 * s);
      c.fill();
    }
  }
  for (let i = 0; i < (w * h) / 560; i++) {
    const x = random(),
      y = random() * 0.68;
    const outside = Math.abs(x - 0.5) > 0.34 || y < 0.21 || y > 0.6;
    star(
      x * w,
      y * h,
      0.22 + random() ** 6 * (outside ? 1.25 : 0.7),
      (0.3 + random() * 0.7) * (1 - y ** 4 * 4) * (outside ? 1 : 0.55),
    );
  }
  for (let i = 0; i < (w * h) / 360; i++) {
    const y = random() * 0.58,
      x = 0.04 + y * 0.45 + (random() + random() + random() - 1.5) * 0.23;
    star(w * x, y * h, random() * 0.67, random() * 0.57);
  }
  for (const [x, y, s] of [
    [0.12, 0.29, 2.1],
    [0.66, 0.095, 1.7],
    [0.88, 0.45, 2],
    [0.31, 0.14, 1.9],
    [0.18, 0.554, 1.7],
    [0.73, 0.57, 1.65],
    [0.94, 0.25, 1.25],
  ])
    star(w * x, h * y, w < 650 ? s * 0.81 : s, 0.93);
  c.globalAlpha = 1;
  function pine(x, y, t, color) {
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(x, y - t);
    for (const side of [1, -1]) {
      for (let j = 0; j < 42; j++) {
        const f = (side > 0 ? j : 41 - j) / 42;
        const drop = t * (0.002 + 0.17 * f) * (0.27 + random() * 0.73);
        c.lineTo(x + side * (t * 0.001 + drop * 0.34), y - t + t * f * 0.82);
        c.lineTo(x + side * drop, y - t + t * f * 0.82 + drop * 0.72);
      }
      if (side === 1) {
        c.lineTo(x + t * 0.016, y - t * 0.12);
        c.lineTo(x + t * 0.016, y + t * 0.1);
        c.lineTo(x - t * 0.016, y + t * 0.1);
        c.lineTo(x - t * 0.016, y - t * 0.12);
      }
    }
    c.closePath();
    c.fill();
  }
  function ridge(level, spread, color, trees, key) {
    function at(x) {
      const u = x / w;
      let n = 0;
      for (let f = 1; f < 640; f *= 2) n += (noise(u * f * 4 + 22, key) - 0.5) / f ** 0.81;
      return h * (level + spread * n - 0.1 * Math.abs(u - 0.57));
    }
    c.beginPath();
    c.moveTo(-2, h + 2);
    for (let x = -2; x <= w + 2; x++) c.lineTo(x, at(x));
    c.lineTo(w + 2, h + 2);
    c.fillStyle = color;
    c.fill();
    if (trees)
      for (let x = 0; x < w; x += 0.75 + random() * trees * 0.056)
        pine(x, at(x) + 2, trees * (random() ** 2 + 0.25), color);
    return at;
  }
  ridge(0.761, 0.1, "#716480", 0, 1);
  ridge(0.779, 0.118, "#4d506d", 0, 33);
  ridge(0.806, 0.106, "#343f5f", 4, 72);
  const hill = ridge(0.864, 0.11, "#202e49", 8, 99);
  for (let i = 0; i < 13; i++) {
    const x = random() * w,
      y = hill(x) + 4 + random() * 25;
    for (let j = 0; j < 14; j++) {
      c.fillStyle = "rgba(255,206,141," + (0.2 + random() * 0.8) + ")";
      c.fillRect(x + random() * 36, y + random() * 8, random() * 1.6 + 0.25, 1);
    }
  }
  ridge(0.924, 0.14, "#111f36", h * 0.025, 8);
  ridge(1.015, 0.185, "#071427", h * 0.044, 61);
  for (let i = 0; i < 86; i++) {
    const a = random(),
      x = (i % 2 ? a : 1 - a) * 0.24;
    pine(w * (i % 2 ? x : 1 - x), h * 1.06, h * (0.15 + random() * 0.33) * (1 - x * 3), "#050f20");
  }
  // A small observatory with a single lit window, silhouetted on the ridge.
  const ox = w * 0.78,
    oy = h * 0.918,
    s = Math.min(h * 0.00085, w * 0.0011);
  c.save();
  c.translate(ox, oy);
  c.scale(s, s);
  c.fillStyle = "#061124";
  c.beginPath();
  c.arc(0, -30, 37, Math.PI, Math.PI * 2);
  c.fill();
  c.fillRect(-37, -31, 74, 190);
  c.fillRect(-43, -33, 86, 5);
  c.strokeStyle = "#435069";
  c.lineWidth = 2;
  c.beginPath();
  c.arc(0, -31, 36, Math.PI, Math.PI * 1.54);
  c.stroke();
  c.save();
  c.translate(-18, -48);
  c.rotate(-0.88);
  c.fillRect(-4, -36, 10, 36);
  c.fillRect(-7, -35, 16, 4);
  c.restore();
  for (let i = 0; i < 3; i++) c.fillRect(-22 + 9 * i, -13, 6, 10);
  c.fillStyle = "#ffbf65";
  c.fillRect(-21, -14, 5, 9);
  c.fillRect(-13, -14, 5, 9);
  glow(-17, -9, 21, "#ffb63270");
  c.restore();
  const bottom = ridge(0.997, 0.09, "#040d1b", h * 0.016, 14);
  for (let i = 0; i < 40; i++) {
    const x = random() * w;
    pine(x, bottom(x) + 7, random() * h * 0.05, "#040d1b");
  }
  ctx.scale(scale, scale);
  return (progress) => {
    const at = Math.min(1, Math.max(0, progress));
    const final = Math.max(0, 1 - Math.abs(progress - 3));
    const dark = Math.min(1, Math.abs(progress), Math.abs(progress - 3));
    ctx.fillStyle = "#050d20";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(sky, 0, 0, w, h * (1 + dark * 0.4 + final * 0.14));
    ctx.fillStyle = "rgba(3,12,29," + (dark * 0.48 + final * 0.34) + ")";
    ctx.fillRect(0, 0, w, h);
    const x = w * (0.75 - 0.54 * at),
      y = h * ((w < 620 ? 0.174 : 0.23) + at * 0.48);
    const length = Math.min(w * 0.25, h * 0.42);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.54);
    const beam = ctx.createLinearGradient(0, 0, length, 0);
    beam.addColorStop(0, "#fffce8");
    beam.addColorStop(0.2, "#ffe3bdc9");
    beam.addColorStop(1, "#ffe0b600");
    ctx.globalAlpha = 1 - at;
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(0, -1.2);
    ctx.lineTo(length, 0);
    ctx.lineTo(0, 1.2);
    ctx.fill();
    ctx.shadowBlur = 12;
    ctx.shadowColor = "#fff3ce";
    ctx.fillRect(0, -0.5, length * 0.35, 1);
    ctx.fillStyle = "#fff9dd";
    ctx.beginPath();
    ctx.arc(0, 0, 2.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
}
