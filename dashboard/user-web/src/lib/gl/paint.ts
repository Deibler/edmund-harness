/** One triangle over a canvas, and a shader that colours it. */

const VERTEX = "attribute vec2 at; void main() { gl_Position = vec4(at, 0.0, 1.0); }";

export type Paint = {
  /** Hand the shader a value: one to four numbers, or a list of fours. */
  set: (name: string, ...value: number[]) => void;
  setAll: (name: string, fours: number[]) => void;
  /** Give the canvas this many dots. */
  resize: (width: number, height: number) => void;
  draw: () => void;
  close: () => void;
};

function build(gl: WebGLRenderingContext, fragment: string): WebGLProgram | null {
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, "at");
  gl.linkProgram(program);
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
  for (const shader of gl.getAttachedShaders(program) ?? []) {
    console.warn("A background could not be drawn.", gl.getShaderInfoLog(shader));
  }
  return null;
}

/** Null where the browser cannot, and then what is behind the canvas shows instead. */
export function createPaint(
  canvas: HTMLCanvasElement,
  fragment: string,
  alpha: boolean,
): Paint | null {
  const gl = canvas.getContext("webgl", { alpha, antialias: false, depth: false });
  const program = gl && build(gl, fragment);
  if (!gl || !program) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const places = new Map<string, WebGLUniformLocation | null>();
  const place = (name: string) => {
    if (!places.has(name)) places.set(name, gl.getUniformLocation(program, name));
    return places.get(name) ?? null;
  };
  const setters = [gl.uniform1fv, gl.uniform2fv, gl.uniform3fv, gl.uniform4fv];
  return {
    set: (name, ...value) => setters[value.length - 1]?.call(gl, place(name), value),
    setAll: (name, fours) => gl.uniform4fv(place(name), fours),
    resize: (width, height) => {
      const [w, h] = [Math.max(1, Math.round(width)), Math.max(1, Math.round(height))];
      if (canvas.width === w && canvas.height === h) return;
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    },
    draw: () => gl.drawArrays(gl.TRIANGLES, 0, 3),
    close: () => gl.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}

/** Any CSS colour as three numbers from 0 to 1. */
export function channels(colour: string): [number, number, number] {
  const c = new OffscreenCanvas(1, 1).getContext("2d") as OffscreenCanvasRenderingContext2D;
  c.fillStyle = colour;
  c.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = c.getImageData(0, 0, 1, 1).data;
  return [r / 255, g / 255, b / 255];
}
