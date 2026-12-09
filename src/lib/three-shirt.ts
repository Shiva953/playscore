/*
 * The shirt as a 3D object, shared by the homepage squad (landing/squad-3d.ts) and the app's avatars (shirt-avatars.ts).
 * Not an extruded outline (a flat face reads as a sticker): the outline is filled with a fine grid and the cloth is
 * modelled on it. Every edge rolls over like a hem, so the sleeves become tubes; the whole body curves round the torso,
 * so the sleeves sweep back; and the two sheets, back and front, meet at the outline. UVs are the kit artwork's
 * 64-unit box. Imported only from modules that are themselves loaded on demand, so three.js stays out of the main bundle.
 */
import { BufferAttribute, BufferGeometry } from "three";

/** The shirt outline (kit.tsx SHIRT), 64 units, y down. */
const SHIRT_PATH = "M24 6 L12 10 L4 22 L11 27 L14 24 L14 57 Q14 60 17 60 L47 60 Q50 60 50 57 L50 24 L53 27 L60 22 L52 10 L40 6 Q36 12 32 12 Q28 12 24 6 Z";

const CELL = 0.5; // grid step, in artwork units
const ROLL = 7; // how far in from a seam (sides, shoulders, sleeves) the cloth rolls round the body
const HEM = 3; // the open edges (hem, cuffs) turn over tighter than a seam, as a stitched hem does
const PUFF = 4.2; // half the body's depth where the cloth lies flat
const BEND = 0.016; // how far the body curves back: the sleeve ends sit ~12 units behind the chest

/** Points along the outline, about every 0.25 units, in artwork coordinates (y down). */
function outline(): [number, number][] {
  const t = SHIRT_PATH.match(/[MLQZ]|-?\d*\.?\d+/g) ?? [];
  const pts: [number, number][] = [];
  let i = 0;
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  const n = () => Number(t[i++]);
  const line = (x1: number, y1: number) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x, y1 - y) / 0.25));
    for (let k = 1; k <= steps; k++) pts.push([x + ((x1 - x) * k) / steps, y + ((y1 - y) * k) / steps]);
    x = x1;
    y = y1;
  };
  while (i < t.length) {
    const c = t[i++];
    if (c === "M") {
      x = sx = n();
      y = sy = n();
      pts.push([x, y]);
    } else if (c === "L") line(n(), n());
    else if (c === "Q") {
      const cx = n();
      const cy = n();
      const x1 = n();
      const y1 = n();
      const steps = 24;
      for (let k = 1; k <= steps; k++) {
        const u = k / steps;
        const a = (1 - u) * (1 - u);
        const b = 2 * u * (1 - u);
        const d = u * u;
        pts.push([a * x + b * cx + d * x1, a * y + b * cy + d * y1]);
      }
      x = x1;
      y = y1;
    } else if (c === "Z") line(sx, sy);
  }
  return pts;
}

/** The hem and the two cuffs: open edges, not seams over the body. */
function isOpenEdge([x, y]: [number, number]): boolean {
  const onSegment = (ax: number, ay: number, bx: number, by: number) => {
    const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
    return Math.hypot(ax + (bx - ax) * t - x, ay + (by - ay) * t - y) < 0.05;
  };
  return y > 59.5 || onSegment(4, 22, 11, 27) || onSegment(53, 27, 60, 22);
}

/**
 * Drape: the folds a shirt makes hanging from the shoulders, in artwork units. Each is a quadratic from (x0,y0) to
 * (x1,y1), bowed 2 units right, with a width and a height (+ ridge, - valley). The mesh is shaped by them and the
 * bump map shades them, so they read at 20px and at 200.
 */
const FOLDS: [number, number, number, number, number, number][] = [
  [17, 25, 23, 56, 7, 0.32],
  [47, 25, 41, 54, 7, 0.28],
  [23, 28, 29, 50, 5, -0.22],
  [42, 28, 36, 50, 5, -0.2],
  [20, 57, 44, 57, 4, 0.16],
];

/** Each fold as a polyline of 24 segments, with its width and height. */
function foldLines(): { pts: [number, number][]; w: number; a: number }[] {
  return FOLDS.map(([x0, y0, x1, y1, w, a]) => {
    const cx = (x0 + x1) / 2 + 2;
    const cy = (y0 + y1) / 2;
    const pts: [number, number][] = [];
    for (let k = 0; k <= 24; k++) {
      const u = k / 24;
      pts.push([(1 - u) ** 2 * x0 + 2 * u * (1 - u) * cx + u * u * x1, (1 - u) ** 2 * y0 + 2 * u * (1 - u) * cy + u * u * y1]);
    }
    return { pts, w, a };
  });
}

/**
 * Where the outline crosses each grid line: rows (y = j * CELL, the x of each crossing) and columns (x = i * CELL,
 * the y of each), sorted. Inside-or-out and every edge crossing are read off these, so building the mesh walks the
 * outline once per grid line rather than once per point.
 */
function crossings(poly: [number, number][], N: number) {
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let j = 0; j <= N; j++) {
    const py = j * CELL;
    const xs: number[] = [];
    for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
      const [xa, ya] = poly[a]!;
      const [xb, yb] = poly[b]!;
      if (ya > py !== yb > py) xs.push(((xb - xa) * (py - ya)) / (yb - ya) + xa);
    }
    rows.push(xs.sort((p, q) => p - q));
  }
  for (let i = 0; i <= N; i++) {
    const px = i * CELL;
    const ys: number[] = [];
    for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
      const [xa, ya] = poly[a]!;
      const [xb, yb] = poly[b]!;
      if (xa > px !== xb > px) ys.push(((yb - ya) * (px - xa)) / (xb - xa) + ya);
    }
    cols.push(ys.sort((p, q) => p - q));
  }
  return { rows, cols };
}

/**
 * The cloth: both sheets of the shirt meshed by marching squares over the grid, so the mesh edge follows the outline
 * to a fraction of a cell. Groups: [0] the back (faces the camera at rest; name and number), [2] the front (seen when
 * the shirt turns, painted mirrored). Positions are centred as before: x -32..32, y -27..+27, z about 0 at the chest.
 */
export function shirtGeometry(): BufferGeometry {
  const poly = outline();
  const N = Math.round(64 / CELL);
  const S = N + 1;
  const { rows, cols } = crossings(poly, N);
  const corner = new Uint8Array(S * S);
  for (let j = 0; j <= N; j++) {
    const xs = rows[j]!;
    let passed = 0;
    for (let i = 0; i <= N; i++) {
      while (passed < xs.length && xs[passed]! < i * CELL) passed++;
      corner[j * S + i] = passed % 2;
    }
  }

  // Outline points bucketed by ROLL, seams and open edges apart, so each vertex's distance looks at nine buckets.
  const B = Math.ceil(64 / ROLL) + 1;
  const seams: [number, number][][] = Array.from({ length: B * B }, () => []);
  const hems: [number, number][][] = Array.from({ length: B * B }, () => []);
  // Every other outline point (0.5 apart) is plenty for a distance that only shapes a 7-unit roll.
  for (const p of poly.filter((_, k) => k % 2 === 0)) (isOpenEdge(p) ? hems : seams)[Math.floor(p[1] / ROLL) * B + Math.floor(p[0] / ROLL)]!.push(p);
  const nearest = (buckets: [number, number][][], x: number, y: number) => {
    const bx = Math.floor(x / ROLL);
    const by = Math.floor(y / ROLL);
    let best = ROLL * ROLL;
    for (let v = by - 1; v <= by + 1; v++)
      for (let u = bx - 1; u <= bx + 1; u++) {
        if (u < 0 || v < 0 || u >= B || v >= B) continue;
        for (const [qx, qy] of buckets[v * B + u]!) {
          const d = (qx - x) ** 2 + (qy - y) ** 2;
          if (d < best) best = d;
        }
      }
    return Math.sqrt(best);
  };
  // 0 at the outline, 1 where the cloth lies flat.
  const edgeDistance = (x: number, y: number) => Math.min(nearest(seams, x, y) / ROLL, nearest(hems, x, y) / HEM, 1);
  // Each fold is a smooth ridge (or valley) across its true distance from the vertex: a distance to discrete points
  // would leave a kink wherever the nearest point changes, and the light picks each one out.
  const drape = foldLines();
  const foldHeight = (x: number, y: number) => {
    let h = 0;
    for (const { pts, w, a } of drape) {
      let best = Infinity;
      for (let k = 1; k < pts.length; k++) {
        const [ax, ay] = pts[k - 1]!;
        const [bx, by] = pts[k]!;
        const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
        const d = (ax + (bx - ax) * t - x) ** 2 + (ay + (by - ay) * t - y) ** 2;
        if (d < best) best = d;
      }
      h += a * Math.exp(-best / (w * 0.6) ** 2);
    }
    return h * 2.4;
  };

  // Vertices: inside grid corners, and the outline's crossing of each grid edge (found by bisection).
  const xs: number[] = [];
  const ys: number[] = [];
  const ds: number[] = [];
  const cornerVertex = new Int32Array(S * S).fill(-1);
  const crossVertex = new Map<number, number>();
  const add = (x: number, y: number, d: number) => {
    xs.push(x);
    ys.push(y);
    ds.push(d);
    return xs.length - 1;
  };
  const atCorner = (i: number, j: number) => {
    const k = j * S + i;
    if (cornerVertex[k]! < 0) cornerVertex[k] = add(i * CELL, j * CELL, edgeDistance(i * CELL, j * CELL));
    return cornerVertex[k]!;
  };
  // Edge between corners (i0,j0) and (i1,j1), exactly one of them inside: the outline's crossing on that grid line.
  const atCross = (i0: number, j0: number, i1: number, j1: number) => {
    const across = j0 === j1;
    const key = Math.min(j0 * S + i0, j1 * S + i1) * 2 + (across ? 0 : 1);
    const hit = crossVertex.get(key);
    if (hit !== undefined) return hit;
    const lo = (across ? Math.min(i0, i1) : Math.min(j0, j1)) * CELL;
    const at = (across ? rows[j0]! : cols[i0]!).find((t) => t >= lo && t <= lo + CELL) ?? lo + CELL / 2;
    const v = across ? add(at, j0 * CELL, 0) : add(i0 * CELL, at, 0);
    crossVertex.set(key, v);
    return v;
  };
  const tris: number[] = [];
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      // Corners clockwise in artwork space (y down): top-left, top-right, bottom-right, bottom-left.
      const c = [
        [i, j],
        [i + 1, j],
        [i + 1, j + 1],
        [i, j + 1],
      ] as const;
      const isIn = c.map(([a, b]) => corner[b * S + a] === 1);
      if (!isIn.some(Boolean)) continue;
      const ring: number[] = [];
      for (let k = 0; k < 4; k++) {
        const [a, b] = c[k]!;
        const [a2, b2] = c[(k + 1) % 4]!;
        if (isIn[k]) ring.push(atCorner(a, b));
        if (isIn[k] !== isIn[(k + 1) % 4]) ring.push(atCross(a, b, a2, b2));
      }
      for (let k = 1; k + 1 < ring.length; k++) tris.push(ring[0]!, ring[k]!, ring[k + 1]!);
    }

  const count = xs.length;
  // A rounded roll at the edge, flat beyond it, with the drape on top. Cubic, not a quarter circle: a circle is
  // vertical at the outline, and on a diagonal edge the grid points nearest it sit at uneven distances, so a steep
  // profile turns that unevenness into a sawtooth silhouette (seen as grain along the shoulders and cuffs). The cubic
  // meets the outline at a finite slope, and the relaxing below irons out what is left.
  const height = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    const r = ds[k]!;
    height[k] = PUFF * (1 - (1 - r) ** 3) + foldHeight(xs[k]!, ys[k]!) * r;
  }
  const near: number[][] = Array.from({ length: count }, () => []);
  for (let t = 0; t < tris.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const a = tris[t + e]!;
      const b = tris[t + ((e + 1) % 3)]!;
      near[a]!.push(b);
      near[b]!.push(a);
    }
  const next = new Float32Array(count);
  for (let pass = 0; pass < 8; pass++) {
    for (let k = 0; k < count; k++) {
      const r = ds[k]!;
      const list = near[k]!;
      if (r === 0 || r > 0.8 || !list.length) {
        next[k] = height[k]!;
        continue;
      }
      let sum = 0;
      for (const m of list) sum += height[m]!;
      next[k] = 0.5 * height[k]! + (0.5 * sum) / list.length;
    }
    height.set(next);
  }
  const pos = new Float32Array(count * 2 * 3);
  const uv = new Float32Array(count * 2 * 2);
  for (let k = 0; k < count; k++) {
    const x = xs[k]! - 32;
    const y = 33 - ys[k]!;
    const h = height[k]!;
    const z = -BEND * x * x + 3;
    for (const [s, side] of [
      [0, 1],
      [1, -1],
    ] as const) {
      const o = k + s * count;
      pos[o * 3] = x;
      pos[o * 3 + 1] = y;
      pos[o * 3 + 2] = z + side * h;
      uv[o * 2] = xs[k]! / 64;
      uv[o * 2 + 1] = 1 - ys[k]! / 64;
    }
  }
  // The rings run clockwise as drawn, and flipping y keeps them clockwise seen from +z: so the back sheet (facing +z)
  // takes them reversed, and the front sheet (facing -z) as written.
  const index = new Uint32Array(tris.length * 2);
  for (let t = 0; t < tris.length; t += 3) {
    index[t] = tris[t]!;
    index[t + 1] = tris[t + 2]!;
    index[t + 2] = tris[t + 1]!;
    index[tris.length + t] = tris[t]! + count;
    index[tris.length + t + 1] = tris[t + 1]! + count;
    index[tris.length + t + 2] = tris[t + 2]! + count;
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  g.setAttribute("uv", new BufferAttribute(uv, 2));
  g.setIndex(new BufferAttribute(index, 1));
  g.addGroup(0, tris.length, 0);
  g.addGroup(tris.length, tris.length, 2);
  g.computeVertexNormals();
  return g;
}

/** The flat base of the bump map (grey 50%): the folds are in the mesh, and the avatars press the lettering into it.
 * (A knit weave lived here; at avatar sizes it only showed as hatching where the cloth turns away from the camera.) */
let foldsCanvas: HTMLCanvasElement | null = null;
export function paintFolds(): HTMLCanvasElement {
  if (foldsCanvas) return foldsCanvas;
  const S = 4;
  const c = document.createElement("canvas");
  c.width = c.height = 64 * S;
  const g = c.getContext("2d")!;
  g.scale(S, S);
  g.fillStyle = "#808080";
  g.fillRect(0, 0, 64, 64);
  return (foldsCanvas = c);
}

