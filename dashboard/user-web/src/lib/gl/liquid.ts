import { CLOTH, clothHeight, dye, lightUp, onTheme } from "./cloth";
import { animate, redraw, spring } from "./motion";
import { channels, createPaint } from "./paint";

/**
 * Liquid glass around the controls inside an element. It bends the cloth
 * behind it, its edge catches the same light, and drops close to each other
 * draw together. The shapes are read from the page, so the glass is always
 * where the controls are.
 */

const MOST_DROPS = 8;

const FRAGMENT = `${CLOTH}
uniform vec2 origin;
uniform float scale;
uniform vec4 drops[${MOST_DROPS}];
uniform float count;
/** Which drop holds the metal, and how full it is. */
uniform vec2 held;
uniform float neck, stir, veil, shade, corner;
uniform vec3 ripple;
uniform vec3 tint, metal, shadow;

float pill(vec2 p, vec4 s) {
  float r = min(min(s.z, s.w), corner);
  return length(max(abs(p - s.xy) - s.zw + r, 0.0)) - r;
}

/** Below zero inside the glass. How far a point belongs to the drop with the metal is left in share. */
float share;
vec4 holder;
float body(vec2 p) {
  p += vec2(sin(p.y * 0.05 + time * 1.3), sin(p.x * 0.021 - time * 1.1)) * (0.8 + 6.0 * stir);
  float all = pill(p, drops[0]);
  share = step(abs(held.x), 0.5);
  holder = drops[0];
  for (int i = 1; i < ${MOST_DROPS}; i++) {
    if (float(i) >= count) break;
    float one = pill(p, drops[i]);
    float part = clamp(0.5 + 0.5 * (all - one) / neck, 0.0, 1.0);
    all = mix(all, one, part) - neck * part * (1.0 - part);
    float holds = step(abs(held.x - float(i)), 0.5);
    share = mix(share, holds, part);
    holder = mix(holder, drops[i], holds);
  }
  return all;
}

void main() {
  vec2 p = gl_FragCoord.xy / scale;
  float below = body(p + vec2(0.0, 12.0));
  // Gone before the edge of the canvas, or it would show as a line.
  float reach = 1.0 - clamp(below / 34.0, 0.0, 1.0);
  float fallen = shade * reach * reach * reach;
  float d = body(p);
  float cover = clamp(0.5 - d * scale, 0.0, 1.0);
  if (cover == 0.0) {
    gl_FragColor = vec4(shadow * fallen, fallen);
    return;
  }
  float mine = share;
  vec2 outward = vec2(body(p + vec2(1.0, 0.0)) - d, body(p + vec2(0.0, 1.0)) - d);
  outward /= max(length(outward), 0.001);
  float edge = 1.0 - smoothstep(0.0, 26.0, -d);

  // A ring that runs out from each letter as it lands.
  vec2 from = p - ripple.xy;
  float far = length(from);
  float ring = sin((far - ripple.z * 210.0) * 0.16) * exp(-abs(far - ripple.z * 210.0) * 0.045 - ripple.z * 3.6);

  // Glass bends what is behind it, most of all at its edge.
  vec2 at = origin + p - outward * edge * edge * 58.0 + from / max(far, 1.0) * ring * 26.0;
  vec3 c = mix(base, cloth(at), 0.9);
  c = mix(c, tint, veil * (1.0 - 0.55 * edge));
  c += light * ring * 0.05;

  // The metal rises to a level, with a surface that moves.
  float surface = mix(-1.2, 1.2, held.y) + sin(p.x * 0.13 + time * 2.6) * (0.05 + 0.3 * stir);
  float wet = smoothstep(-0.05, 0.05, surface - (p.y - holder.y) / holder.w) * smoothstep(0.35, 0.75, mine);
  vec2 lamp = normalize(lampSide());
  float facing = dot(outward, lamp);
  c = mix(c, metal * (1.0 + 0.10 * edge * facing), wet);

  // The edge: a hair of light on the side of the lamp, a fainter one across.
  float hair = smoothstep(2.4, 0.3, -d);
  c = mix(c, shadow, (0.14 - 0.10 * wet) * edge * edge * max(-facing, 0.0));
  c = mix(c, light, hair * (0.10 + 0.75 * pow(max(facing, 0.0), 2.0) + 0.30 * pow(max(-facing, 0.0), 3.0)));
  c = mix(c, light, 0.10 * edge * edge * max(facing, 0.0));
  float rest = fallen * (1.0 - cover);
  gl_FragColor = vec4(c * cover + shadow * rest, cover + rest);
}`;

/** A ripple has faded by then. */
const RIPPLE_S = 1.4;

/** Room around the controls for the shadow and for the glass to move in. */
export const ROOM = 48;
/** A tall field keeps the corners of a short one. */
const CORNER = 36;
/** More than a button and its field are a board: they stand apart, and only touch when one swells. */
const BOARD_NECK = 13;
/** More dots than this look no better. */
const MOST_DOTS = 1_800_000;

export type Liquid = {
  /** How full the last drop is, from 0 to 1. Full, it draws the two together. */
  fill: (part: number) => void;
  /** Something landed on the glass, at this place across the first drop, from 0 to 1. */
  touch: (across: number) => void;
  /** Something touched it at this point of the window. */
  touchAt: (x: number, y: number) => void;
  /** Shake it. */
  stir: () => void;
  close: () => void;
};

/**
 * Drops that stand beside each other, and not a field with its button or a
 * button alone: more than two, or one marked as something. The mark by itself
 * is "true" in the page and says nothing. Taken for a board, a button is never
 * filled, and its light words stand on light glass.
 */
export const isBoard = (marks: readonly (string | undefined)[]): boolean =>
  marks.length > 2 || marks.some((mark) => mark === "metal" || mark === "clear");

/** `host` holds the canvas and the controls, which are marked `data-drop`. */
export function startLiquid(canvas: HTMLCanvasElement, host: Element): Liquid | null {
  const paint = createPaint(canvas, FRAGMENT, true);
  if (!paint) return null;
  const full = spring(0, 60, 11);
  const shaken = spring(0, 90, 7);
  const ripple = { x: 0, y: 0, since: 10 };

  const recolour = () => {
    dye(paint, canvas);
    const theme = getComputedStyle(canvas);
    const read = (name: string) => theme.getPropertyValue(`--glass-${name}`);
    for (const name of ["tint", "metal", "shadow"]) paint.set(name, ...channels(read(name)));
    for (const name of ["veil", "shade"]) paint.set(name, Number(read(name)));
    redraw();
  };
  recolour();
  const untheme = onTheme(recolour);

  // A field that grows as it is written in takes the glass with it.
  const sized = new ResizeObserver(redraw);
  for (const el of [canvas, ...host.querySelectorAll("[data-drop]")]) sized.observe(el);

  const stop = animate((now) => {
    if (!canvas.checkVisibility({ visibilityProperty: true })) return false;
    const box = canvas.getBoundingClientRect();
    if (box.width === 0) return false;
    const controls = [...host.querySelectorAll<HTMLElement>("[data-drop]")]
      .filter((el) => el.offsetWidth > 0)
      .slice(0, MOST_DROPS);
    const drops = controls.flatMap((el) => {
      const r = el.getBoundingClientRect();
      const [w, h] = [r.width / 2, r.height / 2];
      return [r.left - box.left + w, box.bottom - r.top - h, w, h];
    });
    const board = isBoard(controls.map((el) => el.dataset.drop));
    const most = Math.sqrt(MOST_DOTS / (box.width * box.height));
    const scale = Math.min(devicePixelRatio, 2, most) * now.detail;
    paint.resize(box.width * scale, box.height * scale);
    lightUp(paint, now);
    paint.set("scale", scale);
    paint.set("corner", CORNER);
    paint.set("origin", box.left, clothHeight() - box.bottom);
    const level = full.step(now.took);
    // On a board it is the one marked for it; otherwise the last, and one on its own is full.
    const holds = board
      ? controls.findIndex((el) => el.dataset.drop === "metal")
      : controls.length - 1;
    paint.set("held", holds, board || holds === 0 ? 1 : level);
    paint.set("neck", board ? BOARD_NECK : 12 + 34 * Math.max(0, level) ** 3);
    paint.set("stir", Math.abs(shaken.step(now.took)));
    ripple.since += now.took / 1000;
    paint.set("ripple", ripple.x, ripple.y, ripple.since);
    paint.set("count", controls.length);
    paint.setAll("drops", drops);
    paint.draw();
    return full.moving || shaken.moving || ripple.since < RIPPLE_S;
  }, true);

  const touchAt = (x: number, y: number) => {
    const box = canvas.getBoundingClientRect();
    ripple.x = x - box.left;
    ripple.y = box.bottom - y;
    ripple.since = 0;
    redraw();
  };
  return {
    fill: (part) => {
      full.to = part;
      redraw();
    },
    touchAt,
    touch: (across) => {
      const field = (host.querySelector("[data-drop]") ?? canvas).getBoundingClientRect();
      touchAt(field.left + field.width * across, field.top + field.height / 2);
    },
    stir: () => {
      shaken.push(6);
      redraw();
    },
    close: () => {
      stop();
      sized.disconnect();
      untheme();
      paint.close();
    },
  };
}
