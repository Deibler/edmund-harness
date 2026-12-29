import { CLOTH, clothHeight, dye, lightUp, onTheme } from "./cloth";
import { animate, redraw, spring } from "./motion";
import { createPaint } from "./paint";

/** The moving background: the cloth over the whole screen. */

const FRAGMENT = `${CLOTH}
uniform float scale;
uniform vec4 words;
uniform float lively;
uniform float reading;

float grain(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

/** How much of the cloth shows on a page of text: a trace behind the words, more around them. */
float around(vec2 at) {
  vec2 off = max(abs(at - words.xy) - words.zw, 0.0);
  float far = smoothstep(0.0, 1.0, length(off * vec2(1.0, 1.6)) / 520.0);
  return mix(0.09, 0.62 + 0.38 * lively, far);
}

/** And on a page that is mostly picture. */
float across(vec2 at) {
  float shorter = min(screen.x, screen.y);
  // Calm behind the words and the name in the top right corner, full elsewhere.
  // The words stand tall on a phone and wide on a desk.
  vec2 shape = screen.y > screen.x ? vec2(0.8, 0.6) : vec2(0.8, 1.0);
  float open = smoothstep(0.12, 0.9, length((at - 0.5 * screen) / shorter * shape));
  vec2 corner = (screen - at) / shorter;
  open *= mix(0.12, 1.0, smoothstep(0.1, 0.62, length(corner * vec2(0.9, 2.0))));
  return mix(0.28, 1.0, open);
}

void main() {
  vec2 at = gl_FragCoord.xy / scale;
  vec3 c = mix(base, cloth(at), mix(across(at), around(at), reading));
  // A grain too fine to see, or long gradients show as bands.
  c += (grain(gl_FragCoord.xy + fract(time)) - 0.5) / 128.0;
  gl_FragColor = vec4(c, 1.0);
}`;

/** More dots than this look no better and cost a small laptop its battery. */
const MOST_DOTS = 1_600_000;

/** Where the page's text is, while any can be seen. */
function wordsOnPage(): DOMRect | null {
  for (const el of document.querySelectorAll("[data-words]")) {
    if (el.checkVisibility({ visibilityProperty: true })) return el.getBoundingClientRect();
  }
  return null;
}

export type Silk = {
  /** More of it shows while something is going on. */
  liven: (on: boolean) => void;
  close: () => void;
};

/**
 * Null where the browser cannot. It keeps quiet behind the element marked
 * `data-words`, and where there is none it takes the whole page.
 */
export function startSilk(canvas: HTMLCanvasElement): Silk | null {
  const paint = createPaint(canvas, FRAGMENT, false);
  if (!paint) return null;
  const lively = spring(0, 14, 8);
  // From the whole page to only around the words, as they come in.
  let words = wordsOnPage();
  const reading = spring(words ? 1 : 0, 10, 6.5);
  let detail = 1;
  const resize = () => {
    const { clientWidth: w, clientHeight: h } = canvas;
    const scale = detail * Math.min(devicePixelRatio, Math.sqrt(MOST_DOTS / Math.max(1, w * h)));
    paint.resize(w * scale, h * scale);
    paint.set("scale", scale);
  };
  const recolour = () => {
    dye(paint, canvas);
    redraw();
  };
  recolour();
  resize();
  const sized = new ResizeObserver(() => {
    resize();
    redraw();
  });
  sized.observe(canvas);
  const untheme = onTheme(recolour);
  const stop = animate((now) => {
    if (now.detail !== detail) {
      detail = now.detail;
      resize();
    }
    lightUp(paint, now);
    paint.set("lively", lively.step(now.took));
    const box = wordsOnPage();
    words = box ?? words;
    reading.to = box ? 1 : 0;
    paint.set("reading", reading.step(now.took));
    const [w, h] = [(words?.width ?? 0) / 2, (words?.height ?? 0) / 2];
    paint.set("words", (words?.left ?? 0) + w, clothHeight() - (words?.top ?? 0) - h, w, h);
    paint.draw();
    return lively.moving || reading.moving;
  });
  return {
    liven: (on) => {
      lively.to = on ? 1 : 0;
      redraw();
    },
    close: () => {
      stop();
      untheme();
      sized.disconnect();
      paint.close();
    },
  };
}
