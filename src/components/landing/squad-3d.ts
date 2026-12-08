/*
 * The squad in 3D: the most-held players' shirts as real objects on the night pitch (8 Dec, after MengTo's
 * "3D feature objects" and "orbit inspect" skills and Riotters' Valessa). Plain three.js, no React: the homepage's
 * <Squad> owns the DOM (buttons, card, fallback shirts) and drives this through a small controller.
 *
 * - One canvas over the scene, one CSS pixel per world unit at z = 0, so a shirt sits exactly over its DOM anchor.
 * - Each shirt is the app's shirt outline extruded with a soft bevel, painted with its kit (pattern, name, number)
 *   and given cloth sheen and fold shading. Lit like the hero: a warm floodlight from the top right, the screen's
 *   gold from behind, a cool fill.
 * - Motion: a drop-in on load, a damped lean toward the pointer and a lift on hover or pin, one
 *   full turn when pinned, a hop when the screen plays that player's moment. Frames render only while the scene is
 *   on screen and something moves; reduced motion gets the composed pose and nothing else.
 */
import {
  ACESFilmicToneMapping,
  CanvasTexture,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  Mesh,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from "three";
import type { ClubIdentity } from "@/lib/identity/clubs";
import { paintFolds, shirtGeometry } from "@/lib/three-shirt";

export interface SquadShirt {
  id: string;
  kit: ClubIdentity;
  /** Surname, as printed across the shoulders. */
  name: string;
  number: number | null;
  /** Lettering colour that reads on the body (see letteringOn in kit.tsx). */
  ink: string;
  /** Entrance delay, ms. */
  delay: number;
}

/** Where a shirt stands, in the host's CSS pixels: its centre and its width. */
export interface Anchor {
  x: number;
  y: number;
  w: number;
}

export interface SquadController {
  setShirts(shirts: SquadShirt[]): void;
  /** One per shirt, in order; null for a shirt that isn't shown at this width. */
  setAnchors(anchors: (Anchor | null)[], width: number, height: number): void;
  /** The shirt under the pointer (or focused), with the pointer's position in the host, for the lean. */
  setHover(index: number | null, px?: number, py?: number): void;
  setPinned(index: number | null): void;
  hop(index: number): void;
  setActive(active: boolean): void;
  dispose(): void;
}

interface Fonts {
  words: string;
  figures: string;
}

/** The back of the shirt, painted like ShirtBack in kit.tsx: body, pattern, collar, name and number. */
function paintBack(s: SquadShirt, fonts: Fonts): HTMLCanvasElement {
  const S = 8; // 512 px over 64 units
  const c = document.createElement("canvas");
  c.width = c.height = 64 * S;
  const g = c.getContext("2d")!;
  g.scale(S, S);
  const k = s.kit;
  g.fillStyle = k.base;
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = k.second;
  switch (k.pattern) {
    case "stripes":
      for (const x of [14, 26, 38, 50]) g.fillRect(x - 3, 0, 6, 64);
      break;
    case "band":
      g.fillStyle = k.trim;
      g.fillRect(25, 0, 14, 64);
      g.fillStyle = k.second;
      g.fillRect(26.5, 0, 11, 64);
      break;
    case "sleeves":
      g.fillRect(0, 0, 14.5, 64);
      g.fillRect(49.5, 0, 14.5, 64);
      break;
    case "hoops":
      for (const y of [22, 36, 50]) g.fillRect(0, y, 64, 6);
      break;
  }
  g.strokeStyle = k.trim;
  g.lineWidth = 2;
  g.lineCap = "round";
  g.beginPath();
  g.moveTo(25, 6.6);
  g.quadraticCurveTo(32, 9.4, 39, 6.6);
  g.stroke();

  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.lineJoin = "round";
  const name = s.name.toUpperCase();
  const nameSize = Math.min(5.6, 30 / Math.max(name.length * 0.5, 1));
  const ctx = g as CanvasRenderingContext2D & { fontStretch?: string; letterSpacing?: string };
  ctx.fontStretch = "extra-condensed";
  ctx.letterSpacing = `${(nameSize * 0.06).toFixed(2)}px`;
  g.font = `600 ${nameSize}px ${fonts.words}`;
  g.strokeStyle = k.base;
  g.lineWidth = 0.9;
  g.strokeText(name, 32, 22);
  g.fillStyle = s.ink;
  g.fillText(name, 32, 22);
  if (s.number != null) {
    ctx.fontStretch = "normal";
    ctx.letterSpacing = "0px";
    g.font = `800 ${s.number >= 10 ? 24 : 26}px ${fonts.figures}`;
    g.lineWidth = 1.4;
    g.strokeText(String(s.number), 32, 49);
    g.fillText(String(s.number), 32, 49);
  }
  return c;
}

/** The front of the shirt: the kit, the collar and a small number on the chest. Painted mirrored, as it's seen through
 * the rear lid. */
function paintFront(s: SquadShirt, fonts: Fonts): HTMLCanvasElement {
  const c = paintBack({ ...s, name: "", number: null }, fonts);
  const g = c.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  const S = c.width / 64;
  const copy = document.createElement("canvas");
  copy.width = copy.height = c.width;
  copy.getContext("2d")!.drawImage(c, 0, 0);
  g.clearRect(0, 0, c.width, c.height);
  g.translate(c.width, 0);
  g.scale(-S, S);
  g.drawImage(copy, 0, 0, 64, 64);
  // A deeper V at the collar, the front's tell.
  g.strokeStyle = s.kit.trim;
  g.lineWidth = 2;
  g.lineCap = "round";
  g.beginPath();
  g.moveTo(26, 6.6);
  g.lineTo(32, 13);
  g.lineTo(38, 6.6);
  g.stroke();
  if (s.number != null) {
    g.textAlign = "center";
    g.font = `800 9px ${fonts.figures}`;
    g.fillStyle = s.ink;
    g.fillText(String(s.number), 41, 26);
  }
  return c;
}

const ease = (k: number) => 1 - (1 - k) ** 4.4; // the lift curve from the inspect skill, close to the house ease
const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);

interface Piece {
  root: Group;
  mesh: Mesh;
  shirt: SquadShirt;
  yaw: number;
  pitch: number;
  lift: number;
  spinFrom: number;
  spinAt: number;
  hopAt: number;
  born: number;
}

export function createSquad(canvas: HTMLCanvasElement, opts: { reduced: boolean; fonts: Fonts; onFirstFrame?: () => void }): SquadController {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  // The canvas spans the hero: 1.5x is sharp enough for cloth and a third fewer pixels than 2x (8 Dec, lag).
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new Scene();
  // Cloth hardly reflects, so a sky/ground light stands in for an environment map: no cubemap to render and no extra
  // shaders to compile while the page loads (8 Dec, lag).
  scene.add(new HemisphereLight(0xdfe6f2, 0x1a2418, 0.9));

  // The hero's light: floodlight from the top right, the screen's gold behind and above, a cool fill from the left.
  const key = new DirectionalLight(0xfff2df, 2.4);
  key.position.set(0.7, 1, 0.9);
  const gold = new DirectionalLight(0xffcc5f, 1.6);
  gold.position.set(0, 0.8, -1);
  const fill = new DirectionalLight(0xaec7df, 0.55);
  fill.position.set(-1, 0.2, 0.6);
  scene.add(key, gold, fill);

  const camera = new PerspectiveCamera(30, 1, 1, 10000);
  const geometry = shirtGeometry();
  const folds = new CanvasTexture(paintFolds());
  let pieces: Piece[] = [];
  let anchors: (Anchor | null)[] = [];
  let width = 0;
  let height = 0;
  let hover: number | null = null;
  let pointer = { x: 0, y: 0 };
  let pinned: number | null = null;
  let active = false;
  let drew = false;
  let compiled = false;
  let last = 0;
  let disposed = false;

  function buildPiece(s: SquadShirt): Piece {
    const texture = (c: HTMLCanvasElement) => {
      const t = new CanvasTexture(c);
      t.colorSpace = SRGBColorSpace;
      t.anisotropy = 4;
      return t;
    };
    const map = texture(paintBack(s, opts.fonts));
    const base = new Color(s.kit.base);
    const sheen = base.clone().lerp(new Color("#ffffff"), 0.35).multiplyScalar(0.62);
    const cloth = { roughness: 0.62, sheen: 0.8, sheenRoughness: 0.5, sheenColor: sheen, clearcoat: 0.08, clearcoatRoughness: 0.6 };
    const back = new MeshPhysicalMaterial({ ...cloth, map, bumpMap: folds, bumpScale: 1.6 });
    const side = new MeshPhysicalMaterial({ ...cloth, color: base });
    const front = new MeshPhysicalMaterial({ ...cloth, map: texture(paintFront(s, opts.fonts)), bumpMap: folds, bumpScale: 1.6 });
    const mesh = new Mesh(geometry, [back, side, front]);
    const root = new Group();
    root.add(mesh);
    scene.add(root);
    return { root, mesh, shirt: s, yaw: 0, pitch: 0, lift: 0, spinFrom: 0, spinAt: -1, hopAt: -1, born: performance.now() + s.delay };
  }

  function clearPieces() {
    for (const p of pieces) {
      scene.remove(p.root);
      for (const m of p.mesh.material as MeshPhysicalMaterial[]) {
        m.map?.dispose();
        m.dispose();
      }
    }
    pieces = [];
  }

  function frame(now: number) {
    if (disposed) return;
    const dt = Math.min((now - (last || now)) / 1000, 1 / 30);
    last = now;
    let moving = false;
    pieces.forEach((p, i) => {
      const a = anchors[i];
      if (!a) {
        p.root.visible = false;
        return;
      }
      p.root.visible = true;
      const scale = a.w / 64;
      const focused = hover === i || pinned === i;

      // Lean toward the pointer while it's over this shirt (bounded, damped); a pinned shirt holds a three-quarter
      // turn. No idle sway: at rest nothing renders, so the page scrolls over a still canvas (8 Dec, lag).
      let yawT = 0;
      let pitchT = 0;
      if (!opts.reduced) {
        if (hover === i) {
          yawT = Math.max(-1, Math.min(1, (pointer.x - a.x) / (a.w * 0.6))) * 0.55;
          pitchT = Math.max(-1, Math.min(1, (pointer.y - a.y) / (a.w * 0.6))) * 0.22;
        } else if (pinned === i) {
          yawT = 0.3;
        }
      }
      const k = opts.reduced ? 1 : damp(9, dt);
      p.yaw += (yawT - p.yaw) * k;
      p.pitch += (pitchT - p.pitch) * k;
      p.lift += ((focused ? 1 : 0) - p.lift) * k;

      // Entrance: drop from above on the house-like curve.
      const since = (now - p.born) / 800;
      const enter = opts.reduced ? 1 : ease(Math.max(0, Math.min(1, since)));
      if (since < 0) p.root.visible = false;

      // One full turn when pinned.
      let spin = 0;
      if (p.spinAt >= 0) {
        const sk = (now - p.spinAt) / 900;
        if (sk >= 1) p.spinAt = -1;
        else spin = ease(sk) * Math.PI * 2 - Math.PI * 2;
      }
      // The moment's hop: up 16px, down, a small second bounce (same shape as the old CSS hop).
      let hop = 0;
      if (p.hopAt >= 0) {
        const hk = (now - p.hopAt) / 900;
        if (hk >= 1) p.hopAt = -1;
        else hop = hk < 0.3 ? 16 * Math.sin((hk / 0.3) * (Math.PI / 2)) : hk < 0.6 ? 16 * Math.cos(((hk - 0.3) / 0.3) * (Math.PI / 2)) : 5 * Math.sin(((hk - 0.6) / 0.4) * Math.PI);
      }

      const x = a.x - width / 2;
      const y = height / 2 - a.y + p.lift * 10 + hop + (1 - enter) * 60;
      p.root.position.set(x, y, p.lift * 20);
      p.root.rotation.set(-0.1 + p.pitch, p.yaw + spin, 0);
      p.root.scale.setScalar(scale * (1 + p.lift * 0.06) * (0.9 + 0.1 * enter));

      if (Math.abs(yawT - p.yaw) > 1e-3 || Math.abs(pitchT - p.pitch) > 1e-3 || Math.abs((focused ? 1 : 0) - p.lift) > 1e-3 || since < 1 || p.spinAt >= 0 || p.hopAt >= 0) moving = true;
    });
    renderer.render(scene, camera);
    if (!drew) {
      drew = true;
      opts.onFirstFrame?.();
    }
    // Stop as soon as everything has settled; the next hover, pin or hop starts it again.
    if (!moving) loop(false);
  }

  let looping = false;
  function loop(on: boolean) {
    if (on === looping) return;
    looping = on;
    last = 0;
    renderer.setAnimationLoop(on ? frame : null);
  }
  function run() {
    if (disposed || !compiled || !width || !pieces.length) return;
    loop(true);
  }

  return {
    setShirts(shirts) {
      clearPieces();
      pieces = shirts.map((s) => buildPiece(s));
      // Compile the cloth shaders off the main thread (KHR_parallel_shader_compile) before the first frame, so loading
      // the squad doesn't freeze scrolling.
      compiled = false;
      void renderer
        .compileAsync(scene, camera)
        .catch(() => null)
        .then(() => {
          compiled = true;
          run();
        });
    },
    setAnchors(next, w, h) {
      anchors = next;
      width = w;
      height = h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.position.set(0, 0, h / 2 / Math.tan((camera.fov * Math.PI) / 360));
      camera.updateProjectionMatrix();
      run();
    },
    setHover(index, px, py) {
      hover = index;
      if (px != null && py != null) pointer = { x: px, y: py };
      run();
    },
    setPinned(index) {
      if (index != null && index !== pinned && !opts.reduced) {
        const p = pieces[index];
        if (p) p.spinAt = performance.now();
      }
      pinned = index;
      run();
    },
    hop(index) {
      const p = pieces[index];
      if (p && !opts.reduced) p.hopAt = performance.now();
      run();
    },
    setActive(next) {
      active = next;
      if (!active) loop(false); // Off screen nothing needs drawing; anything mid-move resumes from where it is.
      else run();
    },
    dispose() {
      disposed = true;
      loop(false);
      clearPieces();
      geometry.dispose();
      folds.dispose();
      renderer.dispose();
    },
  };
}
