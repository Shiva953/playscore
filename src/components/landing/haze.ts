/**
 * The hero's haze: mist drifting through the floodlight beam and lying low over the pitch, as at a night match.
 * One full-screen fragment shader on a transparent WebGL2 canvas, so the page stays #0A0A0A wherever there is no
 * mist. Drawn at half resolution (mist is soft), at most 30 frames a second, only while started; `still` draws a
 * single frame (reduced motion). No WebGL2 means no haze: the CSS beam behind it stays as it is.
 */

const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
out vec4 outColor;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes; // 0..1, y up
  float aspect = uRes.x / uRes.y;
  float t = uTime * 0.035;

  // Mist: warped noise, drifting slowly sideways and up.
  vec2 p = vec2(uv.x * aspect, uv.y) * 2.2;
  vec2 q = vec2(fbm(p + vec2(0.0, t)), fbm(p + vec2(5.2, 1.3) - vec2(t * 0.7, 0.0)));
  float mist = fbm(p + 2.0 * q + vec2(t * 0.5, -t * 0.3));

  // The floodlight: the same beam as the hero's CSS one, from just above the top right, aimed down and left.
  vec2 d = vec2((uv.x - 0.88) * aspect, uv.y - 1.08);
  vec2 aim = vec2(-0.809, -0.588);
  float along = dot(normalize(d), aim);
  float beam = smoothstep(0.86, 0.99, along) * exp(-length(d) * 0.55);
  float lit = beam * smoothstep(0.2, 0.8, mist);

  // Ground mist over the pitch, low in the hero, thin and broken.
  float band = exp(-pow((uv.y - 0.3) / 0.13, 2.0));
  float ground = band * smoothstep(0.4, 0.85, mist);

  float aLit = lit * 0.22;
  float aGround = ground * 0.09;
  vec3 col = vec3(1.0, 0.957, 0.839) * aLit + vec3(0.31, 0.6, 0.35) * aGround;
  // Grain, so the soft light does not band on an 8-bit screen.
  float grain = (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  float a = aLit + aGround;
  outColor = vec4(max(col + grain * step(0.002, a), 0.0), a);
}`;

const SCALE = 0.5;
const FRAME_MS = 1000 / 30;

export type HazeController = { start(): void; stop(): void; dispose(): void };

export function createHaze(canvas: HTMLCanvasElement, { still, onFirstFrame }: { still: boolean; onFirstFrame?: () => void }): HazeController | null {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
  if (!gl || gl.isContextLost()) return null;

  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
  };
  const vs = shader(gl.VERTEX_SHADER, VERT);
  const fs = shader(gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) return null;
  const program = gl.createProgram()!;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const uRes = gl.getUniformLocation(program, "uRes");
  const uTime = gl.getUniformLocation(program, "uTime");

  // Time only advances while drawing, so resuming picks up where the mist left off instead of jumping.
  let time = 40;
  let raf = 0;
  let last = 0;
  let running = false;
  let lost = false;
  let first = true;

  const draw = () => {
    if (lost) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uRes, canvas.width, canvas.height);
    gl.uniform1f(uTime, time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (first) {
      first = false;
      onFirstFrame?.();
    }
  };

  const resize = () => {
    const w = Math.max(1, Math.round(Math.min(canvas.clientWidth, 2560) * SCALE));
    const h = Math.max(1, Math.round(canvas.clientHeight * SCALE));
    if (w === canvas.width && h === canvas.height) return;
    canvas.width = w;
    canvas.height = h;
    if (!running) draw();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    if (now - last < FRAME_MS) return;
    time += Math.min(now - last, 100) / 1000;
    last = now;
    draw();
  };
  const play = () => {
    if (raf || still || lost || document.hidden || !running) return;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  };
  const pause = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };
  const onVisibility = () => (document.hidden ? pause() : play());
  document.addEventListener("visibilitychange", onVisibility);
  const onLost = (e: Event) => {
    e.preventDefault();
    lost = true;
    pause();
    // A lost canvas is painted as a white sad face; hide it and leave the CSS beam.
    canvas.style.visibility = "hidden";
  };
  canvas.addEventListener("webglcontextlost", onLost);

  return {
    start() {
      running = true;
      play();
    },
    stop() {
      running = false;
      pause();
    },
    dispose() {
      pause();
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      canvas.removeEventListener("webglcontextlost", onLost);
      // Free the program but keep the context: React can mount again on this same canvas (strict mode, fast
      // refresh), and getContext would hand back a context lost here, which Chrome paints as a white sad face.
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    },
  };
}
