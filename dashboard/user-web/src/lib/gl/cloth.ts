import type { Moment } from "./motion";
import { type Paint, channels } from "./paint";

/** Cloth in slow light: what the background is made of, and what is seen through the glass. */
export const CLOTH = `
precision highp float;
uniform vec2 screen;
uniform vec2 pointer;
uniform float time;
uniform vec3 base, deep, warm, light;

/** How high the cloth stands: waves that bend each other, so the folds run long. */
float height(vec2 p, float t) {
  vec2 q = vec2(p.x * 1.1 + p.y * 0.6, p.y * 1.7 - p.x * 0.5);
  for (float i = 1.0; i < 5.0; i++) {
    q.x += 0.62 / i * sin(i * 1.45 * q.y + t * 1.1 + i * 1.3);
    q.y += 0.40 / i * cos(i * 1.25 * q.x - t * 0.8 + i * 2.1);
  }
  return sin(q.y * 3.1 + q.x * 0.9) * 0.5 + sin(q.y * 7.3 - q.x * 1.6 + t) * 0.16;
}

vec2 lampSide() { return vec2(-0.5 + pointer.x * 0.3, 0.75 + pointer.y * 0.3); }

/** The cloth at a point of the screen, in pixels from its bottom left. */
vec3 cloth(vec2 at) {
  vec2 p = (at - 0.5 * screen) / min(screen.x, screen.y);
  float t = time * 0.11;
  vec2 away = p - pointer;
  float near = exp(-dot(away, away) * 4.0);
  p += away * near * 0.10;
  // The slope of the cloth says how it catches the light.
  float e = 0.006;
  float h = height(p, t);
  vec2 slope = vec2(height(p + vec2(e, 0), t) - h, height(p + vec2(0, e), t) - h) / e;
  vec3 up = normalize(vec3(-slope * 0.38, 1.0));
  vec3 lamp = normalize(vec3(lampSide(), 0.55));
  float lit = clamp(dot(up, lamp), 0.0, 1.0);
  float shine = pow(clamp(dot(normalize(lamp + vec3(0, 0, 1)), up), 0.0, 1.0), 60.0);
  vec3 c = mix(deep, base, smoothstep(0.0, 0.55, lit));
  c = mix(c, warm, smoothstep(0.5, 1.0, lit) * 0.85);
  return mix(c, light, shine * (0.7 + 0.3 * near));
}
`;

const COLOURS = ["base", "deep", "warm", "light"] as const;

/** The cloth's colours, from the theme's `--silk-*`. */
export function dye(paint: Paint, on: Element): void {
  const theme = getComputedStyle(on);
  for (const name of COLOURS) {
    paint.set(name, ...channels(theme.getPropertyValue(`--silk-${name}`)));
  }
}

/** The cloth goes on under a phone's toolbar, past the end of the page. */
export const clothHeight = (): number =>
  document.querySelector<HTMLElement>(".silk")?.offsetHeight ??
  document.documentElement.clientHeight;

export function lightUp(paint: Paint, now: Moment): void {
  paint.set("screen", document.documentElement.clientWidth, clothHeight());
  paint.set("pointer", now.pointer.x, now.pointer.y);
  paint.set("time", now.time);
}

/** Again whenever the theme changes between light and dark. */
export function onTheme(change: () => void): () => void {
  const seen = new MutationObserver(change);
  seen.observe(document.documentElement, { attributeFilter: ["class"] });
  return () => seen.disconnect();
}
