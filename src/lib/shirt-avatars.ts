/*
 * The app's player avatars in 3D (8 Dec). Lists, tables and feeds can show dozens of shirts at once, and a browser
 * allows only a handful of live WebGL contexts, so the shirts are not live scenes: one small offscreen renderer draws
 * each club/number shirt once, from the same cloth model as the homepage squad (three-shirt.ts), and the result is
 * cached as an image. The <Kit> component shows its SVG until that image is ready (see shirt-avatar-store.ts).
 *
 * Seen from the back with a big number, as a shirt hangs in a kit room. Drawn at 2-3x and scaled down, for clean
 * edges at 15px. Framing matches the SVG: the turned shirt is fitted to the flat outline's box (56 x 54 of the 64-unit
 * artwork), so a 3D shirt takes the place of the flat one at the same size.
 */
import {
  Box3,
  CanvasTexture,
  Color,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshPhysicalMaterial,
  NeutralToneMapping,
  OrthographicCamera,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import type { ClubIdentity } from "@/lib/identity/clubs";
import { paintFolds, shirtGeometry } from "@/lib/three-shirt";

export interface ShirtBaker {
  /** Resolves once the shaders are compiled (in parallel, off the main thread). */
  ready: Promise<void>;
  /** Draws one shirt at `px` square and encodes it. Synchronous drawing; the PNG encode is async. */
  bake(kit: ClubIdentity, number: number | null, px: number): Promise<Blob | null>;
}

const ART = 256; // the front's artwork: 4 px per unit

/** The back of the shirt: body, pattern, the collar band and cuffs, and the number large across it. */
function paintBack(g: CanvasRenderingContext2D, kit: ClubIdentity, number: number | null, figures: string) {
  g.setTransform(ART / 64, 0, 0, ART / 64, 0, 0);
  g.fillStyle = kit.base;
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = kit.second;
  switch (kit.pattern) {
    case "stripes":
      for (const x of [14, 26, 38, 50]) g.fillRect(x - 3, 0, 6, 64);
      break;
    case "band":
      g.fillStyle = kit.trim;
      g.fillRect(25, 0, 14, 64);
      g.fillStyle = kit.second;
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
  g.strokeStyle = kit.trim;
  g.lineCap = "round";
  g.lineWidth = 2.6;
  g.beginPath();
  g.moveTo(24.4, 6.6);
  g.quadraticCurveTo(28, 11.6, 32, 11.6);
  g.quadraticCurveTo(36, 11.6, 39.6, 6.6);
  g.stroke();
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(4.6, 22.8);
  g.lineTo(10.8, 26.6);
  g.moveTo(59.4, 22.8);
  g.lineTo(53.2, 26.6);
  g.stroke();
  // A rim of the shirt's own colour round the number, as a heat-pressed number has, so it reads across stripes.
  if (number != null) drawNumber(g, number, figures, kit.number, kit.base);
}

/** The shirt number across the back, sized to sit inside the torso (x 17..47). */
function drawNumber(g: CanvasRenderingContext2D, number: number, figures: string, ink: string, rim?: string) {
  const ctx = g as CanvasRenderingContext2D & { letterSpacing?: string };
  const text = String(number);
  let size = 30;
  ctx.letterSpacing = `${(-0.05 * size).toFixed(2)}px`;
  g.font = `700 ${size}px ${figures}`;
  const w = g.measureText(text).width;
  if (w > 28) {
    size *= 28 / w;
    ctx.letterSpacing = `${(-0.05 * size).toFixed(2)}px`;
    g.font = `700 ${size}px ${figures}`;
  }
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  if (rim) {
    g.strokeStyle = rim;
    g.lineWidth = size * 0.06;
    g.lineJoin = "round";
    g.strokeText(text, 32, 33 + size * 0.36);
  }
  g.fillStyle = ink;
  g.fillText(text, 32, 33 + size * 0.36);
  ctx.letterSpacing = "0px";
}

export function createShirtBaker(figures: string): ShirtBaker {
  const canvas = document.createElement("canvas");
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, preserveDrawingBuffer: true, powerPreference: "low-power" });
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  // Neutral keeps each club's colours true at avatar size; filmic curves shift them.
  renderer.toneMapping = NeutralToneMapping;

  const scene = new Scene();
  // Studio light, as a kit is shot: a soft key from the upper left that lands the middle of the back on the club's own
  // colour, little fill, so the torso darkens as it curves away and the sleeves fall into shade behind it.
  scene.add(new HemisphereLight(0xffffff, 0x15171b, 0.55));
  const key = new DirectionalLight(0xfffaf3, 4.2);
  key.position.set(-0.3, 0.55, 1);
  const fill = new DirectionalLight(0xdfe6f5, 0.4);
  fill.position.set(1, 0.1, 0.7);
  const rim = new DirectionalLight(0xffffff, 1.2);
  rim.position.set(0.6, 0.8, -1);
  scene.add(key, fill, rim);

  const camera = new OrthographicCamera(-32, 32, 32, -32, -100, 100);
  camera.position.set(0, 0, 50);

  const art = document.createElement("canvas");
  art.width = art.height = ART;
  const paint = art.getContext("2d")!;
  const map = new CanvasTexture(art);
  map.colorSpace = SRGBColorSpace;
  map.anisotropy = 4;
  // Folds and knit (three-shirt.ts), with the number pressed on top, as a heat-pressed number stands off the cloth.
  const relief = document.createElement("canvas");
  relief.width = relief.height = ART;
  const press = relief.getContext("2d")!;
  const bumpMap = new CanvasTexture(relief);
  bumpMap.anisotropy = 4;
  const cloth = { roughness: 0.7, sheen: 0.8, sheenRoughness: 0.45, clearcoat: 0.04, clearcoatRoughness: 0.7 };
  const back = new MeshPhysicalMaterial({ ...cloth, map, bumpMap, bumpScale: 0.5 });
  const front = new MeshPhysicalMaterial({ ...cloth });
  const mesh = new Mesh(shirtGeometry(), [back, front, front]);
  mesh.rotation.set(0.1, -0.22, 0);
  // Fit the turned shirt to the flat outline's box: x 4..60, y 6..60 of the artwork, i.e. 56 wide, centred at (0, -1) in the camera.
  mesh.updateMatrixWorld(true);
  const box = new Box3().setFromObject(mesh, true);
  const size = box.getSize(new Vector3());
  const fit = Math.min(56 / size.x, 54 / size.y);
  mesh.scale.setScalar(fit);
  const centre = box.getCenter(new Vector3()).multiplyScalar(fit);
  mesh.position.set(-centre.x, -1 - centre.y, 0);
  scene.add(mesh);

  // Drawn at 3x and scaled down: MSAA alone leaves the rolled edges and the trim stepped at every size.
  const out = document.createElement("canvas");
  const outCtx = out.getContext("2d")!;

  const ready = renderer
    .compileAsync(scene, camera)
    .catch(() => undefined)
    .then(() => undefined);

  return {
    ready,
    bake(kit, number, px) {
      paintBack(paint, kit, number, figures);
      map.needsUpdate = true;
      press.setTransform(1, 0, 0, 1, 0, 0);
      press.drawImage(paintFolds(), 0, 0, ART, ART);
      if (number != null) {
        press.setTransform(ART / 64, 0, 0, ART / 64, 0, 0);
        press.filter = "blur(1px)";
        drawNumber(press, number, figures, "rgba(255,255,255,0.55)");
        press.filter = "none";
      }
      bumpMap.needsUpdate = true;
      const base = new Color(kit.base);
      front.color.copy(base);
      const sheen = base.clone().lerp(new Color("#ffffff"), 0.4).multiplyScalar(0.6);
      back.sheenColor.copy(sheen);
      front.sheenColor.copy(sheen);
      const draw = px * 3;
      if (canvas.width !== draw) renderer.setSize(draw, draw, false);
      renderer.render(scene, camera);
      if (out.width !== px) out.width = out.height = px;
      outCtx.clearRect(0, 0, px, px);
      outCtx.imageSmoothingQuality = "high";
      outCtx.drawImage(canvas, 0, 0, px, px);
      return new Promise((resolve) => out.toBlob(resolve, "image/png"));
    },
  };
}
