/*
 * The player's token as a coin, for the player card (8 Dec, after MotionSites' "Fin Coin": a thick coin with a
 * chrome rim and the mark on its face). Club colours on an enamel face, the shirt number raised from it, the
 * ticker round the edge of the face. It turns slowly while the card is open; reduced motion holds a three-quarter
 * pose. One small canvas, reused as the card moves from player to player.
 */
import {
  ACESFilmicToneMapping,
  CanvasTexture,
  CylinderGeometry,
  DirectionalLight,
  Mesh,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { ClubIdentity } from "@/lib/identity/clubs";

export interface CoinFace {
  kit: ClubIdentity;
  number: number | null;
  ticker: string;
  ink: string;
}

export interface CoinController {
  setFace(face: CoinFace, fonts: { figures: string; words: string }): void;
  setActive(active: boolean): void;
  dispose(): void;
}

const N = 512;
const blank = () => {
  const c = document.createElement("canvas");
  c.width = c.height = N;
  return c;
};

/** Paints a face into the coin's two canvases (reused for every player, so switching only re-uploads them). */
function paintFace(f: CoinFace, fonts: { figures: string; words: string }, color: HTMLCanvasElement, bump: HTMLCanvasElement) {
  const g = color.getContext("2d")!;
  const b = bump.getContext("2d")!;
  const r = N / 2;
  // Enamel face in the club's body colour, a band of its second colour, the trim as the inner ring.
  g.fillStyle = f.kit.base;
  g.fillRect(0, 0, N, N);
  const shade = g.createRadialGradient(r * 0.7, r * 0.6, r * 0.1, r, r, r);
  shade.addColorStop(0, "rgba(255,255,255,0.12)");
  shade.addColorStop(1, "rgba(0,0,0,0.25)");
  g.fillStyle = shade;
  g.fillRect(0, 0, N, N);
  g.lineWidth = 34;
  g.strokeStyle = f.kit.pattern === "solid" ? f.kit.trim : f.kit.second;
  g.beginPath();
  g.arc(r, r, r - 40, 0, Math.PI * 2);
  g.stroke();
  // Ticks, like a dial's edge.
  g.strokeStyle = f.ink;
  g.globalAlpha = 0.5;
  g.lineWidth = 3;
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2;
    const r0 = r - 70;
    const r1 = r - (i % 5 === 0 ? 86 : 78);
    g.beginPath();
    g.moveTo(r + Math.cos(a) * r0, r + Math.sin(a) * r0);
    g.lineTo(r + Math.cos(a) * r1, r + Math.sin(a) * r1);
    g.stroke();
  }
  g.globalAlpha = 1;

  b.fillStyle = "#000";
  b.fillRect(0, 0, N, N);
  b.strokeStyle = "#777";
  b.lineWidth = 34;
  b.beginPath();
  b.arc(r, r, r - 40, 0, Math.PI * 2);
  b.stroke();

  const label = f.number != null ? String(f.number) : f.ticker.slice(0, 3);
  const size = label.length > 2 ? 150 : 230;
  for (const [ctx, fill] of [
    [g, f.ink],
    [b, "#fff"],
  ] as const) {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `800 ${size}px ${fonts.figures}`;
    ctx.fillStyle = fill;
    ctx.fillText(label, r, r + size * 0.06);
  }
  g.font = `600 30px ${fonts.words}`;
  g.fillStyle = f.ink;
  g.textAlign = "center";
  g.fillText(f.ticker.toUpperCase(), r, N - 104);
}

/** `size` in CSS px: the card is built hidden, so the canvas can't be measured. */
export function createCoin(canvas: HTMLCanvasElement, opts: { reduced: boolean; size: number }): CoinController {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  const w = opts.size;
  const h = opts.size;
  renderer.setSize(w, h, false);

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = env;
  scene.environmentIntensity = 0.9;
  const key = new DirectionalLight(0xfff2df, 2.2);
  key.position.set(1, 1.2, 1.4);
  const gold = new DirectionalLight(0xffcc5f, 0.9);
  gold.position.set(-1, 0.6, -0.8);
  scene.add(key, gold);

  const camera = new PerspectiveCamera(28, w / h, 0.1, 20);
  camera.position.set(0, 0, 4.6);

  // Thick coin facing the camera: cylinder's caps are groups 1 (top) and 2 (bottom).
  const geometry = new CylinderGeometry(1, 1, 0.26, 96, 1);
  geometry.rotateX(Math.PI / 2);
  const rim = new MeshPhysicalMaterial({ color: 0xd9dde2, metalness: 1, roughness: 0.22 });
  const enamel = { roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12, bumpScale: 3 };
  const face = new MeshPhysicalMaterial(enamel);
  const back = new MeshPhysicalMaterial(enamel);
  const coin = new Mesh(geometry, [rim, face, back]);
  scene.add(coin);

  // The face textures exist from the start, so the shaders compile once (in parallel, off the main thread) and a new
  // player only repaints the canvases. The caps' UVs run sideways once the cylinder faces the camera: a quarter turn
  // puts the art upright on both faces (checked from the front and the back).
  const colorArt = blank();
  const bumpArt = blank();
  const art = (c: HTMLCanvasElement, srgb: boolean) => {
    const t = new CanvasTexture(c);
    if (srgb) t.colorSpace = SRGBColorSpace;
    t.center.set(0.5, 0.5);
    t.rotation = Math.PI / 2;
    return t;
  };
  const map = art(colorArt, true);
  const bumpMap = art(bumpArt, false);
  for (const m of [face, back]) {
    m.map = map;
    m.bumpMap = bumpMap;
  }

  let active = false;
  let disposed = false;
  let compiled = false;
  let painted = false;
  const go = () => renderer.setAnimationLoop(compiled && painted && (active || opts.reduced) ? frame : null);
  void renderer
    .compileAsync(scene, camera)
    .catch(() => null)
    .then(() => {
      compiled = true;
      go();
    });

  function frame(now: number) {
    if (disposed) return;
    coin.rotation.set(0.18, opts.reduced ? -0.55 : (now / 1000) * 1.1, 0);
    renderer.render(scene, camera);
    if (opts.reduced) renderer.setAnimationLoop(null);
  }

  return {
    setFace(f, fonts) {
      paintFace(f, fonts, colorArt, bumpArt);
      map.needsUpdate = bumpMap.needsUpdate = true;
      painted = true;
      go();
    },
    setActive(next) {
      active = next;
      go();
    },
    dispose() {
      disposed = true;
      renderer.setAnimationLoop(null);
      map.dispose();
      bumpMap.dispose();
      face.dispose();
      back.dispose();
      rim.dispose();
      geometry.dispose();
      env.dispose();
      pmrem.dispose();
      renderer.dispose();
    },
  };
}
