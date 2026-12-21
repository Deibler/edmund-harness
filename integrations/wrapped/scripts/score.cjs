// Rebuild from the repository root. See integrations/wrapped/README.md for the FFmpeg command.
// "First Light" · ten linked movements in compound time. Four bars at 100 bpm.
// A picked-up sixth, a rising line and a falling answer return in the letter.
const R = 32000,
  beat = 0.6,
  N = Math.round(16 * beat * R),
  mix = new Float32Array(N * 10);
const { sin, cos, exp, PI, tanh } = Math;
let seed = 4152;
const random = () =>
  (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
const chords = {
  D: [38, 50, 57, 62, 66, 69],
  D9: [38, 54, 57, 62, 64, 69],
  A: [33, 52, 57, 61, 64, 69],
  As: [33, 52, 57, 62, 64, 69],
  C: [37, 52, 57, 61, 64, 71],
  B: [35, 50, 54, 59, 62, 66],
  G: [31, 50, 55, 59, 62, 69],
  G9: [31, 50, 57, 59, 62, 66],
  E: [40, 52, 55, 59, 62, 66],
  F: [42, 54, 57, 61, 64, 69],
};
const parts = [
  ["D9 C B G9", 0.38, 0, [69, 74, 78, 76, 71, 69, 64, 66]], // the window
  ["G D A B", 0.69, 0.58, [71, 74, 78, 81, 76, 73, 74, 71]], // small things
  ["B G D A", 0.83, 0.93, [66, 71, 74, 76, 78, 81, 85, 81]], // motion
  ["G F E As", 0.64, 0.5, [79, 78, 76, 73, 71, 67, 69, 73]], // seeing the pattern
  ["D9 G9 F B", 0.48, 0.28, [69, 66, 67, 71, 73, 76, 74, 71]], // the second look
  ["B F G9 D9", 0.27, 0.09, [66, 62, 61, 64, 59, 62, 64, 66]], // a question
  ["E G D As", 0.59, 0.46, [64, 67, 71, 74, 76, 78, 81, 76]], // lift
  ["G9 D B A", 0.74, 0.5, [69, 74, 78, 76, 71, 74, 73, 69]], // first phrase in a new harmony
  ["D G B A", 0.91, 1, [78, 81, 83, 86, 85, 81, 76, 73]], // celebration
  ["B G As D", 0.46, 0.22, [69, 74, 78, 76, 71, 69, 66, 62]],
]; // home
for (const [p, [names, energy, drums, tune]] of parts.entries()) {
  const buf = new Float32Array(N);
  function note(at, key, v, kind, span) {
    const freq = 440 * 2 ** ((key - 69) / 12),
      w = 2 * PI * freq,
      off = Math.round(at * R * beat);
    let last = 0,
      low = 0;
    const stop = Math.min(N - off, Math.floor(R * span * beat));
    for (let k = 0; k < stop; k++) {
      const t = k / R,
        r = w * t,
        rand = random() * 2 - 1;
      let s;
      if (kind === "piano")
        s =
          (sin(r) +
            0.34 * sin(2.001 * r) * exp(-2.5 * t) +
            0.19 * sin(r * 3.003) * exp(-3 * t) +
            0.34 * sin(r * 1.002) +
            0.1 * sin(r * 4.01) * exp(-7 * t)) *
          exp(-1.74 * t) *
          Math.min(1, t * 140);
      if (kind === "strings")
        s =
          (sin(r + 0.19 * sin(29 * t)) +
            0.48 * sin(r * 0.997) +
            0.26 * sin(2 * r) +
            0.19 * sin(r * 1.004) +
            0.14 * sin(3 * r)) *
          Math.min(1, t * 3) *
          Math.min(1, ((stop - k) / R) * 2.2);
      if (kind === "pick")
        s =
          (sin(r) +
            0.44 * sin(r * 2.003) +
            0.2 * sin(3 * r) * exp(-5 * t) +
            0.12 * rand * exp(-35 * t)) *
          exp(-5 * t) *
          Math.min(1, t * 340);
      if (kind === "bass")
        s =
          (sin(r) + 0.36 * sin(r * 2) + 0.18 * sin(3 * r)) *
          exp(-1.25 * t) *
          Math.min(1, t * 29);
      if (kind === "bell")
        s =
          (sin(r) +
            0.24 * sin(r * 2.714) * exp(-2 * t) +
            0.14 * sin(r * 4.08) * exp(-5 * t)) *
          exp(-2.45 * t) *
          Math.min(1, t * 120);
      if (kind === "drum")
        s =
          sin(t * 322 + 6 * (1 - exp(-37 * t))) * exp(-12 * t) +
          0.04 * rand * exp(-60 * t);
      if (kind === "brush") s = (rand - last) * exp(-32 * t);
      if (kind === "clap") {
        low += 0.42 * (rand - low);
        s =
          (low + 0.13 * sin(t * 1165)) *
          exp(-19 * t) *
          (0.63 + 0.37 * sin(290 * t));
      }
      last = rand;
      buf[k + off] += v * s * Math.min(1, (stop - k) / 240);
    }
  }
  names.split(" ").forEach((code, b) => {
    const [root, ...ch] = chords[code],
      t = 4 * b;
    const e = energy * (p === 7 ? 0.65 + 0.14 * b : 1);
    note(t, root, 0.13 + 0.09 * e, "bass", 3.1);
    if (e > 0.49) note(t + 2, root + 7, 0.12 * e, "bass", 1.7);
    ch.slice(1, 4).forEach((n, j) =>
      note(t + 0.034 * j, n, 0.023 + 0.026 * e, "strings", 5.2),
    );
    for (let i = 0; i < 12; i++) {
      if (p === 0 && b === 0 && i % 3) continue;
      if (e < 0.4 && i % 2) continue;
      const order = [0, 1, 3, 2, 4, 1, 2, 1, 3, 4, 2, 1];
      note(
        t + i / 3 + (i % 3 ? 0.013 : 0),
        ch[order[i]],
        (0.035 + 0.08 * e) * (i % 3 ? 0.63 : 1),
        "pick",
        1.45,
      );
    }
    if (drums > 0) {
      for (let j = 0; j < 4; j++) {
        if (j % 2 === 0) note(t + j, 42, 0.26 * drums, "drum", 0.85);
        if (j % 2) note(t + j, 65, 0.14 * drums, "clap", 0.6);
        note(t + j + 0.67, 65, 0.036 * drums, "brush", 0.4);
        if (drums > 0.6) note(t + j, 65, 0.018 * drums, "brush", 0.4);
      }
      if (drums > 0.75 && b < 3) note(t + 3.66, 44, 0.145 * drums, "drum", 0.5);
    }
    const keys = [tune[b * 2], tune[2 * b + 1]];
    for (const j of [0, 1]) {
      const at = t + (j ? (b === 3 ? 1.66 : 2) : 0),
        key = keys[j];
      note(at, key, 0.145, "piano", 4);
      if (p === 0 || p === 3 || p === 9 || b >= 2)
        note(at + 0.035, key + 12, 0.028 + e * 0.02, "bell", 3);
      if (p === 7 || p === 8) note(at, key, 0.053, "strings", 3.6);
      if (e > 0.49 && b < 3 && j === 0)
        note(at + 1.66, ch[4], 0.068, "piano", 1.8);
      if ((p === 1 || p === 2 || p === 8) && j && b !== 3)
        note(at + 1.33, ch[3] + 12, 0.07, "bell", 1.8);
    }
  });
  for (let i = 0; i < N; i++) {
    let sample = buf[i];
    for (const [delta, gain] of [
      [0.184, 0.115],
      [0.307, 0.094],
      [0.61, 0.053],
      [0.926, 0.032],
    ])
      sample += (buf[i - Math.floor(R * delta)] || 0) * gain;
    const gain = Math.min(1, i / (R * 0.008), (N - i) / (R * 0.32));
    mix[p * N + i] = 0.84 * tanh(sample * 1.45) * gain;
  }
}
process.stdout.write(Buffer.from(mix.buffer));
