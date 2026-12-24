/**
 * Finished-puzzle check (owner's request 2026-11-08: "capture the whole puzzle when it's completed
 * and count the pieces").
 *
 * Given an assembled area found by the scan (its outline in photo px):
 * 1. Its 4 corners: the box-outline finder's, when each of its corners lies on the outline;
 *    otherwise the 4 sides fitted as straight lines to the outline (a missing corner piece only
 *    cuts the outline's corner off), then snapped to the puzzle's real edge in the photo.
 * 2. Straightened (rectify.ts, true shape from the corner geometry).
 * 3. Rows and columns from the seams: thin dark lines (darker than the pixels 3 px either side),
 *    summed along each axis; the repeat length of each profile (autocorrelation) is one piece.
 *    With the grid known, a count within 1 of it is read at the grid's count when an even comb of
 *    that count, anchored at the puzzle's edges, fits the seams clearly better (gridCountFits).
 * 4. Gaps: cells whose middle is mostly table (colour of the table just outside the puzzle), that
 *    part plain — a missing piece shows the table through it (its neighbours' knobs reach in).
 */
import type { Cv } from './loadCv';
import type { PixelBuffer } from './frameAnalyser';
import { cvGuard } from './loadCv';
import { withScope } from './scope';
import { findBoxQuad, orderCorners, rectifyQuad, type Point } from './rectify';
import { deltaE, rgbToLab } from './tableModel';
import { applyH, fitHomography } from '../geo/homography';
import type { Vec2 } from '../project/types';

export interface AssembledGrid {
  /** Corners in photo px (TL, TR, BR, BL). */
  cornersPx: Point[];
  /** Width : height of the straightened puzzle. */
  aspect: number;
  /** Seams counted across (columns) and down (rows), unrounded. */
  colsExact: number;
  rowsExact: number;
  cols: number;
  rows: number;
  /** How clearly the seams repeat (0–1, autocorrelation at the period / at lag 0). */
  seamStrength: number;
  /** Cells that look like a missing piece (column, row; 0-based from top-left). */
  gaps: Array<[number, number]>;
  /** Each gap's centre in photo px. */
  gapsPx: Array<[number, number]>;
  /**
   * Each gap's sides (top, right, bottom, left, in the reported orientation): what the missing
   * piece has there, read from the hole's outline where it borders a piece still in place:
   * 't' knob out (the hole reaches into the neighbour), 'b' knob in (the neighbour's knob reaches
   * into the hole), 'f' the puzzle's edge, 'o' another gap (unknown), '?' not readable.
   */
  gapSides: string[];
  /** How many of the gaps have the colour of the table beside the puzzle (the others lie in a darker or brighter light). */
  sameLight: number;
  /** Cells in the table's colour that look just like the piece beside them, with a seam between: a plain sky, or a hole in it. No gaps. */
  unsure: number;
}

/** Below this seam strength the count is not trusted. */
export const SEAM_OK = 0.12;

/** Repeat length of `p` between lo and hi: the strongest autocorrelation peak there, then refined
 *  to a fraction of a pixel from the peak near m × that length (m ≈ half the profile's pieces). */
function period(p: Float64Array, lo: number, hi: number): { lag: number; strength: number } {
  const n = p.length;
  let mean = 0;
  for (const v of p) mean += v;
  mean /= n;
  const d = Float64Array.from(p, (v) => v - mean);
  let v0 = 0;
  for (const v of d) v0 += v * v;
  v0 /= n;
  const ac = (l: number) => {
    let s = 0;
    for (let i = 0; i + l < n; i++) s += d[i]! * d[i + l]!;
    return s / (n - l);
  };
  let best = -Infinity;
  let lag = lo;
  for (let l = lo; l <= hi && l < n - 1; l++) {
    const s = ac(l);
    if (s > best) [best, lag] = [s, l];
  }
  let P = lag;
  const m = Math.floor((0.5 * n) / lag);
  if (m >= 2) {
    let b2 = -Infinity;
    let l2 = m * lag;
    for (let l = Math.round(m * lag - lag / 3); l <= Math.round(m * lag + lag / 3) && l < n - 1; l++) {
      const s = ac(l);
      if (s > b2) [b2, l2] = [s, l];
    }
    P = l2 / m;
  }
  return { lag: P, strength: v0 > 0 ? Math.max(0, best) / v0 : 0 };
}

/** 4 corners from an outline (flat x, y, photo px). */
export function quadFromOutline(cv: Cv, outline: number[]): Point[] | null {
  return cvGuard(cv, () =>
    withScope((s) => {
      if (outline.length < 8) return null;
      const pts = s.keep(cv.matFromArray(outline.length / 2, 1, cv.CV_32FC2, outline));
      const hull = s.keep(new cv.Mat());
      cv.convexHull(pts, hull, false, true);
      const peri = cv.arcLength(hull, true);
      for (let eps = 0.01; eps < 0.2; eps *= 1.3) {
        const ap = s.keep(new cv.Mat());
        cv.approxPolyDP(hull, ap, eps * peri, true);
        if (ap.rows === 4) {
          const d: Float32Array = ap.data32F;
          const q = orderCorners([
            [d[0]!, d[1]!],
            [d[2]!, d[3]!],
            [d[4]!, d[5]!],
            [d[6]!, d[7]!],
          ]);
          return q;
        }
        if (ap.rows < 4) return null;
      }
      return null;
    }),
  );
}

/**
 * The puzzle's 4 sides as straight lines fitted to the outline (each through the outline points
 * near that side's extreme, in the frame of the outline's own tilt), intersected. A missing corner
 * piece or two only cut the outline's corner off; the lines still meet where the corner is (owner's
 * IMG_9280: 10 pieces out at the top right).
 */
export function quadByLines(outline: number[]): Point[] | null {
  const n = outline.length / 2;
  if (n < 16) return null;
  // Tilt: the angle that minimises the outline's bounding-box area (search in 0.5° steps over ±45°).
  let bestA = Infinity;
  let th = 0;
  for (let a = -45; a < 45; a += 0.5) {
    const c = Math.cos((a * Math.PI) / 180);
    const s = Math.sin((a * Math.PI) / 180);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = outline[2 * i]!;
      const y = outline[2 * i + 1]!;
      const u = c * x + s * y;
      const v = -s * x + c * y;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    if ((u1 - u0) * (v1 - v0) < bestA) [bestA, th] = [(u1 - u0) * (v1 - v0), (a * Math.PI) / 180];
  }
  const c = Math.cos(th);
  const s = Math.sin(th);
  // Densify (outline points can be far apart along straight runs) so each side has enough points.
  const pts: Array<[number, number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    const ax = outline[2 * i]!;
    const ay = outline[2 * i + 1]!;
    const bx = outline[(2 * i + 2) % (2 * n)]!;
    const by = outline[(2 * i + 3) % (2 * n)]!;
    const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 4));
    for (let j = 0; j < k; j++) {
      const x = ax + ((bx - ax) * j) / k;
      const y = ay + ((by - ay) * j) / k;
      pts.push([x, y, c * x + s * y, -s * x + c * y]);
    }
  }
  const us = pts.map((p) => p[2]).sort((a, b) => a - b);
  const vs = pts.map((p) => p[3]).sort((a, b) => a - b);
  const q = (arr: number[], f: number) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(f * arr.length)))]!;
  const [uLo, uHi, vLo, vHi] = [q(us, 0.005), q(us, 0.995), q(vs, 0.005), q(vs, 0.995)];
  const band = 0.03 * Math.min(uHi - uLo, vHi - vLo);
  // Sides in order top (v low), right (u high), bottom (v high), left (u low).
  const sides: Array<(p: [number, number, number, number]) => boolean> = [
    (p) => p[3] < vLo + band,
    (p) => p[2] > uHi - band,
    (p) => p[3] > vHi - band,
    (p) => p[2] < uLo + band,
  ];
  const lines: Array<[number, number, number]> = [];
  for (const f of sides) {
    const sel = pts.filter(f).map((p) => [p[0], p[1]] as Point);
    if (sel.length < 12) return null;
    const l = fitLine(sel);
    if (!l) return null;
    lines.push(l);
  }
  const corners: Point[] = [];
  for (let e = 0; e < 4; e++) {
    const [a1, b1, c1] = lines[(e + 3) % 4]!;
    const [a2, b2, c2] = lines[e]!;
    const det = a1 * b2 - a2 * b1;
    if (Math.abs(det) < 1e-9) return null;
    corners.push([(c1 * b2 - c2 * b1) / det, (a1 * c2 - a2 * c1) / det]);
  }
  return orderCorners(corners);
}

/** Total-least-squares line a x + b y = c through the points, refitted on the closest 70 % (3 times). */
function fitLine(pts: Point[]): [number, number, number] | null {
  let line: [number, number, number] | null = null;
  for (let it = 0; it < 4 && pts.length >= 6; it++) {
    let mx = 0;
    let my = 0;
    for (const [x, y] of pts) ((mx += x), (my += y));
    mx /= pts.length;
    my /= pts.length;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const [x, y] of pts) {
      sxx += (x - mx) ** 2;
      syy += (y - my) ** 2;
      sxy += (x - mx) * (y - my);
    }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const l: [number, number, number] = [-Math.sin(th), Math.cos(th), -Math.sin(th) * mx + Math.cos(th) * my];
    line = l;
    pts = pts
      .map((p) => [p, Math.abs(l[0] * p[0] + l[1] * p[1] - l[2])] as const)
      .sort((u, v) => u[1] - v[1])
      .slice(0, Math.max(6, Math.round(0.7 * pts.length)))
      .map((u) => u[0]);
  }
  return line;
}

/**
 * Snaps each side of a first quad to the puzzle's real edge in the photo: along the side, the
 * strongest step from darker (puzzle) to brighter (table) within ±6 % of the side across it; a
 * straight line through those points (stray bumps drop out); the 4 lines intersected. The
 * scan's outline can run along the photo's edge where the puzzle nearly touches it (IMG_9272).
 */
export function snapQuad(rgba: PixelBuffer, q: Point[]): Point[] | null {
  const W = rgba.width;
  const H = rgba.height;
  const lum = (x: number, y: number): number | null => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H) return null;
    const k = yi * rgba.stride + xi * 4;
    return 0.299 * rgba.data[k]! + 0.587 * rgba.data[k + 1]! + 0.114 * rgba.data[k + 2]!;
  };
  const cx = (q[0]![0] + q[1]![0] + q[2]![0] + q[3]![0]) / 4;
  const cy = (q[0]![1] + q[1]![1] + q[2]![1] + q[3]![1]) / 4;
  const lines: Array<[number, number, number]> = [];
  for (let e = 0; e < 4; e++) {
    const A = q[e]!;
    const B = q[(e + 1) % 4]!;
    const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
    const tx = (B[0] - A[0]) / len;
    const ty = (B[1] - A[1]) / len;
    let nx = ty;
    let ny = -tx;
    if (((A[0] + B[0]) / 2 - cx) * nx + ((A[1] + B[1]) / 2 - cy) * ny < 0) ((nx = -nx), (ny = -ny));
    const reach = Math.round(0.06 * len);
    const w = Math.max(2, Math.round(len / 600));
    const pts: Point[] = [];
    for (let t = 0.08; t <= 0.92; t += 0.01) {
      const px = A[0] + t * (B[0] - A[0]);
      const py = A[1] + t * (B[1] - A[1]);
      const prof: Array<number | null> = [];
      for (let s = -reach - 2 * w; s <= reach + 2 * w; s++) prof.push(lum(px + s * nx, py + s * ny));
      let best = 0;
      let at = NaN;
      for (let s = -reach; s <= reach; s++) {
        let o = 0;
        let i = 0;
        let ok = true;
        for (let k = 1; k <= 2 * w && ok; k++) {
          const a = prof[s + k + reach + 2 * w];
          const b = prof[s - k + reach + 2 * w];
          if (a == null || b == null) ok = false;
          else ((o += a), (i += b));
        }
        if (!ok) continue;
        const step = (o - i) / (2 * w);
        if (step > best) [best, at] = [step, s];
      }
      if (best > 12 && Number.isFinite(at)) pts.push([px + at * nx, py + at * ny]);
    }
    if (pts.length < 20) return null;
    const l = fitLine(pts);
    if (!l) return null;
    lines.push(l);
  }
  const out: Point[] = [];
  for (let k = 0; k < 4; k++) {
    const [a1, b1, c1] = lines[(k + 3) % 4]!;
    const [a2, b2, c2] = lines[k]!;
    const det = a1 * b2 - a2 * b1;
    if (Math.abs(det) < 1e-6) return null;
    out.push([(c1 * b2 - c2 * b1) / det, (a1 * c2 - a2 * c1) / det]);
  }
  const size = Math.hypot(q[2]![0] - q[0]![0], q[2]![1] - q[0]![1]);
  for (let k = 0; k < 4; k++) if (Math.hypot(out[k]![0] - q[k]![0], out[k]![1] - q[k]![1]) > 0.1 * size) return null;
  return out;
}

function polyArea(c: ArrayLike<number>): number {
  let a = 0;
  for (let i = 0, n = c.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += c[i]! * c[j + 1]! - c[j]! * c[i + 1]!;
  }
  return Math.abs(a) / 2;
}

/**
 * The finished puzzle's 4 corners for an assembled area (outline in photo px): the box-picture
 * outline finder (straight strong edges) when its quad agrees with the area (similar size, same
 * place), else the area's own simplified outline snapped to the photo's edges.
 */
export function puzzleQuad(cv: Cv, rgba: PixelBuffer, outline: number[]): Point[] | null {
  const area = polyArea(outline);
  // Area centroid (outline points are unevenly spaced).
  let cx = 0;
  let cy = 0;
  let a2 = 0;
  for (let i = 0, n = outline.length; i < n; i += 2) {
    const j = (i + 2) % n;
    const cr = outline[i]! * outline[j + 1]! - outline[j]! * outline[i + 1]!;
    a2 += cr;
    cx += (outline[i]! + outline[j]!) * cr;
    cy += (outline[i + 1]! + outline[j + 1]!) * cr;
  }
  cx /= 3 * a2;
  cy /= 3 * a2;
  const box = findBoxQuad(cv, rgba, 'RGBA');
  if (box) {
    const q = box.map(([x, y]) => [x * rgba.width, y * rgba.height] as Point);
    const a = polyArea(q.flat());
    const qx = (q[0]![0] + q[1]![0] + q[2]![0] + q[3]![0]) / 4;
    const qy = (q[0]![1] + q[1]![1] + q[2]![1] + q[3]![1]) / 4;
    // …and each corner near the outline: a quad that agrees only on average can still be the table
    // or the floor on one side (owner's IMG_9280, with pieces out at a corner).
    const near = q.every((c) => distToPoly(outline, c) < 0.06 * Math.sqrt(area));
    if (a > 0.75 * area && a < 1.25 * area && Math.hypot(qx - cx, qy - cy) < 0.1 * Math.sqrt(area) && near) return q;
  }
  const q0 = quadByLines(outline) ?? quadFromOutline(cv, outline);
  return q0 ? (snapQuad(rgba, q0) ?? q0) : null;
}

/** Distance from a point to a closed polygon's boundary (flat x, y). */
function distToPoly(poly: number[], [px, py]: Point): number {
  let best = Infinity;
  for (let i = 0, n = poly.length; i < n; i += 2) {
    const ax = poly[i]!;
    const ay = poly[i + 1]!;
    const bx = poly[(i + 2) % n]!;
    const by = poly[(i + 3) % n]!;
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx - px, ay + t * dy - py));
  }
  return best;
}

/**
 * How well an even comb of n pieces, anchored at both ends of a seam profile (the puzzle's edges),
 * lands on seams: for each of the n − 1 inner seams the strongest profile value within
 * ±GRID_COMB_REACH of a piece of where the comb puts it, averaged, over the profile's mean (`lo`:
 * the unmeasured margin at each end).
 */
function combFit(p: Float64Array, n: number, lo: number): number {
  const len = p.length;
  let mean = 0;
  for (let i = lo; i < len - lo; i++) mean += p[i]!;
  mean /= Math.max(1, len - 2 * lo);
  if (n < 2 || mean <= 0) return 0;
  const P = len / n;
  let s = 0;
  for (let k = 1; k < n; k++) {
    let best = 0;
    for (let x = Math.max(0, Math.round((k - GRID_COMB_REACH) * P)); x <= Math.min(len - 1, Math.round((k + GRID_COMB_REACH) * P)); x++)
      best = Math.max(best, p[x]!);
    s += best;
  }
  return s / (n - 1) / mean;
}

/**
 * The grid's count `g` is read instead of the rounded repeat count `read` (both along one axis of the
 * straightened picture): `exact` within 1 of it, and the comb of g fits the seams GRID_COMB_MARGIN
 * better than the comb of the read count.
 */
function gridCountFits(p: Float64Array, read: number, g: number, exact: number, lo: number): boolean {
  if (read === g || Math.abs(exact - g) >= 1) return false;
  return combFit(p, g, lo) >= GRID_COMB_MARGIN * combFit(p, read, lo);
}

/** A corner of the quad within `margin` px of the photo's edge (or outside it). */
function nearPhotoEdge(rgba: PixelBuffer, q: Point[], margin: number): boolean {
  return q.some(([x, y]) => x < margin || y < margin || x > rgba.width - 1 - margin || y > rgba.height - 1 - margin);
}

/**
 * Comb of a count (combFit), measured on the owner's 4 photos of the puzzle (IMG_9244, 9272, 9280,
 * 9281, 2026-11-11): the seams lie within a fifth of a piece of the even comb of the true count
 * (36 rows, 28 columns), so a reach of 0.15 piece. The true count fits 1.20–1.71 × better than
 * either count next to it (IMG_9244's rows: 36 2.64, 37 1.68); a quad cut a whole piece short fits
 * the grid's count 0.51–0.63 × as well as the shorter count, and a wrong grid one more across
 * (29 on IMG_9272) 0.54 ×. A quad cut half a piece short fits both about as badly (0.92–1.18 ×):
 * that's what the photo-edge rule is for (GRID_EDGE_MARGIN). Photos cropped so the photo's edge
 * cuts the puzzle (IMG_9244, 9280, 9281; 13 crops) were never read at the grid's count by this
 * rule, with or without the photo-edge rule. The margin 1.15 stays under the smallest true fit
 * measured (1.20).
 */
const GRID_COMB_REACH = 0.15;
const GRID_COMB_MARGIN = 1.15;
/** The grid's count is not read on a puzzle whose corner lies within this many pieces of the photo's edge. */
const GRID_EDGE_MARGIN = 0.5;

/**
 * Counts rows and columns of an assembled puzzle and looks for gaps. `pieceCount` (from the box)
 * sets the search range; `grid` (the puzzle's known columns × rows) decides which way round the
 * count is reported, and a count within 1 of it is read at the grid's own count when the seams fit
 * that clearly better (gridCountFits). The count is never forced otherwise.
 */
export function readAssembledGrid(
  cv: Cv,
  rgba: PixelBuffer,
  corners: Point[],
  opts: { pieceCount: number; grid?: { cols: number; rows: number } | null },
): AssembledGrid | null {
  const rect = rectifyQuad(cv, rgba, 'RGBA', corners, { maxSide: 3000 });
  const { width: W, height: H, data } = rect;
  if (W < 64 || H < 64) return null;
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = 0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!;
  // Seam width ~ 2–4 px here; compare with 3 px either side.
  const R = Math.max(2, Math.round(Math.min(W, H) / 700));
  const m = Math.round(0.02 * Math.min(W, H));
  const px = new Float64Array(W);
  const py = new Float64Array(H);
  for (let y = Math.max(R, m); y < H - Math.max(R, m); y++)
    for (let x = Math.max(R, m); x < W - Math.max(R, m); x++) {
      const v = g[y * W + x]!;
      px[x] = px[x]! + Math.max(0, Math.min(g[y * W + x - R]!, g[y * W + x + R]!) - v);
      py[y] = py[y]! + Math.max(0, Math.min(g[(y - R) * W + x]!, g[(y + R) * W + x]!) - v);
    }
  // Search near the size a piece must have for the box's piece count (knob outlines also repeat,
  // at about a third of a piece, so an open search can lock onto them). A count off by up to
  // ~35 % either way is still found.
  const side = Math.sqrt((W * H) / Math.max(1, opts.pieceCount));
  const cx = period(px, Math.max(4, Math.floor(0.65 * side)), Math.ceil(1.5 * side));
  const cy = period(py, Math.max(4, Math.floor(0.65 * side)), Math.ceil(1.5 * side));
  let colsExact = W / cx.lag;
  let rowsExact = H / cy.lag;
  let cornersPx = corners;
  // Cells across and down the straightened picture (its own x and y, before any turn).
  let nX = Math.round(W / cx.lag);
  let nY = Math.round(H / cy.lag);
  // Report in the puzzle's own orientation when the grid is known and the photo is turned.
  if (opts.grid) {
    const asIs = Math.abs(Math.round(colsExact) - opts.grid.cols) + Math.abs(Math.round(rowsExact) - opts.grid.rows);
    const turned = Math.abs(Math.round(rowsExact) - opts.grid.cols) + Math.abs(Math.round(colsExact) - opts.grid.rows);
    if (turned < asIs) {
      [colsExact, rowsExact] = [rowsExact, colsExact];
      cornersPx = [corners[1]!, corners[2]!, corners[3]!, corners[0]!];
    }
  }
  const turnedNow = cornersPx !== corners;
  // The repeat length can be off by over 1 % (rows of a real puzzle differ a little in height: the
  // seams drift up to a fifth of a piece against an even comb), so a count near x.5 can round the
  // wrong way: owner's IMG_9244 read 36.58 rows (28 × 37) for its 36. When the grid is known and a
  // count is within 1 of it, the seams decide: an even comb of the grid's count, anchored at the
  // puzzle's edges, must fit them clearly better than one of the read count (gridCountFits).
  // Not when the puzzle may be cut off by the photo's edge: its outline then ends anywhere in a row.
  if (opts.grid && !nearPhotoEdge(rgba, corners, GRID_EDGE_MARGIN * Math.sqrt(polyArea(corners.flat()) / Math.max(1, opts.pieceCount)))) {
    const [gX, gY] = turnedNow ? [opts.grid.rows, opts.grid.cols] : [opts.grid.cols, opts.grid.rows];
    if (gridCountFits(px, nX, gX, W / cx.lag, Math.max(R, m))) nX = gX;
    if (gridCountFits(py, nY, gY, H / cy.lag, Math.max(R, m))) nY = gY;
  }
  const cols = turnedNow ? nY : nX;
  const rows = turnedNow ? nX : nY;

  // Gaps: the table's colour from a ring just outside the puzzle.
  const table = ringLab(rgba, corners);
  const gaps: Array<[number, number]> = [];
  const gapsPx: Array<[number, number]> = [];
  const gapRect: Array<[number, number]> = [];
  const toPhoto = fitHomography(
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    corners as Vec2[],
  );
  /** The table's colour in each gap. */
  const { empty: labs, ...counts } = table ? emptyCells(data, g, W, H, nX, nY, table) : { empty: new Map<number, Lab>(), sameLight: 0, unsure: 0 };
  for (let j = 0; j < nY; j++)
    for (let i = 0; i < nX; i++) {
      if (!labs.has(j * nX + i)) continue;
      // In the reported orientation (turned: the straightened picture's x runs down the puzzle).
      // Turned: the puzzle's columns run down the straightened picture and its rows right to left.
      gaps.push(turnedNow ? [j, nX - 1 - i] : [i, j]);
      gapRect.push([i, j]);
      if (toPhoto) gapsPx.push(applyH(toPhoto, [(i + 0.5) / nX, (j + 0.5) / nY]));
    }
  let gapSides: string[] = [];
  if (gapRect.length) {
    const sidesRect = holeSides(data, W, H, nX, nY, labs);
    // Turned: the reported top is the straightened picture's right side, and so on round.
    gapSides = sidesRect.map((sd) => (turnedNow ? [1, 2, 3, 0].map((k) => sd[k]).join('') : sd));
  }
  return {
    cornersPx,
    aspect: rect.aspect,
    colsExact,
    rowsExact,
    cols,
    rows,
    seamStrength: Math.min(cx.strength, cy.strength),
    gaps,
    gapsPx,
    gapSides,
    ...counts,
  };
}

type Lab = [number, number, number];

interface EmptyCells {
  /** By number: the table's colour in each. */
  empty: Map<number, Lab>;
  sameLight: number;
  unsure: number;
}

/**
 * The empty cells of the straightened puzzle (`data`, W × H, its brightness `g`; nX × nY cells):
 * 1. most of the cell's middle is the colour of the table round the puzzle, and plain. When a cell beside it looks the same, though, there
 *    must be no seam between them: with one, it is a piece of a plain sky, or a hole in it (`unsure`);
 * 2. or two cells side by side are plain, in a lighter or darker shade of the table (HOLE), and have no seam between them: the light on a
 *    table differs by up to 20 levels of L from one end of a puzzle to the other. One such cell alone can be a piece (15 of 1,313 loose
 *    pieces of the owner's skyline puzzle are as plain and as near the table's tint): it is empty when it has the colour of a hole near it, or
 *    the one that the table round the puzzle has at that place, and nothing beside it looks like it;
 * 3. or the table runs on into it from an empty cell beside it, with no seam between them.
 */
function emptyCells(
  data: Uint8ClampedArray,
  g: Float32Array,
  W: number,
  H: number,
  nX: number,
  nY: number,
  { lab: tableLab, bright, through }: Ring,
): EmptyCells {
  const cw = W / nX;
  const ch = H / nY;
  const looks: CellLook[] = [];
  const clear = new Map<number, Lab>();
  const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1] ?? 0;
  for (let j = 0; j < nY; j++)
    for (let i = 0; i < nX; i++) {
      const labs: Lab[] = [];
      const lums: number[] = [];
      for (let y = Math.round((j + 0.25) * ch); y < (j + 0.75) * ch; y += 2)
        for (let x = Math.round((i + 0.25) * cw); x < (i + 0.75) * cw; x += 2) {
          const k = (y * W + x) * 4;
          labs.push(rgbToLab(data[k]!, data[k + 1]!, data[k + 2]!));
          lums.push(g[y * W + x]!);
        }
      // 1. Neighbours' knobs reach into a missing piece's cell, so not all of it is table (owner's IMG_9280).
      const near = lookOf(labs, lums, tableLab, GAP_PIXEL_DELTA_E);
      if (near.share >= GAP_SHARE && deltaE(near.lab, tableLab) / GAP_DELTA_E + near.sd / GAP_SD < 1) clear.set(j * nX + i, near.lab);
      looks.push(lookOf(labs, lums, [0, 1, 2].map((c) => median(labs.map((v) => v[c]!))) as Lab, HOLE.like));
    }
  // The table as it looks in those holes; round the puzzle it can be darker.
  const [L0, a0, b0] = clear.size >= HOLE.enough ? ([0, 1, 2].map((c) => median([...clear.values()].map((v) => v[c]!))) as Lab) : tableLab;
  const top = Math.min(L0 + HOLE.shine, Math.max(L0, bright)) + HOLE.brighter;
  const tint = ({ lab: [, a, b] }: CellLook) => Math.hypot(a - a0, b - b0);
  /** Whether a cell's middle can be table, by its colour. */
  const like = (c: CellLook, more: 0 | 1) => tint(c) <= HOLE.tint + more && c.lab[0] >= L0 - HOLE.darker - 5 * more && c.lab[0] <= top + 5 * more;
  // Lines from middle to middle, a little apart, each place on them the mean over a short bar across the way: a seam is a thin dark line
  // across all of them.
  const bar = Math.max(1, Math.round(HOLE.bar * Math.min(cw, ch)));
  const clampX = (x: number) => Math.max(0, Math.min(W - 1, x));
  const clampY = (y: number) => Math.max(0, Math.min(H - 1, y));
  const runsOn = (i: number, j: number, di: number, dj: number): boolean => {
    const len = di ? cw : ch;
    const back = Math.max(2, Math.round(HOLE.within * len));
    let clean = 0;
    for (let o = -0.3; o < 0.301; o += 0.06) {
      const x0 = (i + 0.5 + (dj ? o : 0)) * cw;
      const y0 = (j + 0.5 + (di ? o : 0)) * ch;
      const v: number[] = [];
      let step = 0;
      for (let t = 0; t <= len && step <= HOLE.step; t++) {
        const x = Math.round(x0 + di * t);
        const y = Math.round(y0 + dj * t);
        let sum = 0;
        for (let k = -bar; k <= bar; k++) sum += g[clampY(y + (di ? k : 0)) * W + clampX(x + (dj ? k : 0))]!;
        v.push(sum / (2 * bar + 1));
        if (t >= back) step = Math.max(step, Math.abs(v[t]! - v[t - back]!));
      }
      if (step <= HOLE.even) return true;
      if (step <= HOLE.step && ++clean >= HOLE.lines) return true;
    }
    return false;
  };
  /** The cells beside a cell. */
  const beside = (n: number): number[] => {
    const [i, j] = [n % nX, Math.floor(n / nX)];
    return [i > 0 ? n - 1 : -1, i < nX - 1 ? n + 1 : -1, n - nX, j < nY - 1 ? n + nX : -1].filter((m) => m >= 0);
  };
  const seams = new Map<number, boolean>();
  /** Whether the table runs on from a cell to one beside it. */
  const open = (n: number, m: number): boolean => {
    const [a, b] = [Math.min(n, m), Math.max(n, m)];
    const key = 2 * a + (b - a === 1 ? 0 : 1);
    let is = seams.get(key);
    if (is === undefined) seams.set(key, (is = runsOn(a % nX, Math.floor(a / nX), b - a === 1 ? 1 : 0, b - a === 1 ? 0 : 1)));
    return is;
  };
  const off = (n: number, m: number) => deltaE(looks[n]!.lab, looks[m]!.lab);
  // 1.
  const empty = new Map<number, Lab>();
  const unsure = new Set<number>();
  for (const n of clear.keys()) {
    const same = beside(n).filter((m) => clear.has(m) || off(n, m) < HOLE.same);
    if (!same.length || same.some((m) => open(n, m))) empty.set(n, tableLab);
    else unsure.add(n);
  }
  const sameLight = empty.size;
  // 2.
  const plain = looks.map((c, n) => empty.has(n) || (!unsure.has(n) && c.sd <= HOLE.sd && c.share >= HOLE.share && like(c, 0)));
  const paired = looks.flatMap((_, n) => (plain[n] && !empty.has(n) && beside(n).some((m) => plain[m] && open(n, m)) ? [n] : []));
  for (const n of paired) empty.set(n, looks[n]!.lab);
  const far = (n: number, m: number) => Math.hypot((n % nX) - (m % nX), Math.floor(n / nX) - Math.floor(m / nX));
  const alone = looks.flatMap((_, n) => {
    if (!plain[n] || empty.has(n) || beside(n).some((m) => empty.has(m) || off(n, m) < HOLE.apart)) return [];
    const near = [...empty.keys()].sort((a, b) => far(n, a) - far(n, b)).slice(0, HOLE.near);
    const table = [...near.map((m) => looks[m]!.lab), ...through(((n % nX) + 0.5) / nX, (Math.floor(n / nX) + 0.5) / nY)];
    return table.some((v) => deltaE(v, looks[n]!.lab) <= HOLE.asNear) ? [n] : [];
  });
  for (const n of alone) empty.set(n, looks[n]!.lab);
  // 3.
  const todo = [...empty.keys()];
  for (let n = todo.pop(); n !== undefined; n = todo.pop())
    for (const m of beside(n)) {
      if (empty.has(m) || !like(looks[m]!, 1) || !open(n, m)) continue;
      empty.set(m, looks[m]!.lab);
      unsure.delete(m);
      todo.push(m);
    }
  return { empty, sameLight, unsure: unsure.size };
}

/** The look of a cell's middle. */
interface CellLook {
  /** Mean colour of the pixels that are like `at`, their share, and how much their brightness varies (8-bit luma). */
  lab: Lab;
  share: number;
  sd: number;
}

function lookOf(labs: Lab[], lums: number[], at: Lab, within: number): CellLook {
  const lab: Lab = [0, 0, 0];
  let n = 0;
  let s1 = 0;
  let s2 = 0;
  labs.forEach((v, k) => {
    if (deltaE(v, at) >= within) return;
    n++;
    for (let c = 0; c < 3; c++) lab[c]! += v[c]!;
    s1 += lums[k]!;
    s2 += lums[k]! ** 2;
  });
  if (!n) return { lab: at, share: 0, sd: Infinity };
  return { lab: lab.map((v) => v / n) as Lab, share: n / labs.length, sd: Math.sqrt(Math.max(0, s2 / n - (s1 / n) ** 2)) };
}

/**
 * Empty cells in another light than the table round the puzzle (emptyCells, 2 and 3). Measured on the owner's four photos of *The Kiss*
 * (2026-12-24): 188 pairs of empty cells side by side and 7,191 of pieces.
 */
const HOLE = {
  /** So many clear holes tell the table's colour better than what lies round the puzzle. */
  enough: 3,
  /** Plain: pixels like the cell's middle one (ΔE), their share at least, and how much their brightness varies at most (8-bit luma). */
  like: 5,
  share: 0.5,
  sd: 4,
  /**
   * Off the table's tint (a, b) at most, darker than it (L) at most, and brighter at most than it gets round the puzzle, up to `shine` more
   * than in the middle: a lamp's glare on the puzzle hides its seams.
   */
  tint: 6,
  darker: 25,
  brighter: 2.5,
  shine: 15,
  /**
   * No seam: along at least this many of 11 lines the brightness (a mean over a bar of ± `bar` × a cell across the way) never changes by more
   * than `step` levels `within` this share of a cell, or along one by no more than `even`. Between two holes it mostly changes by 1 to 3,
   * between two pieces by 17 or more in 99 of 100 pairs (6 of the 7,191 have no more than 10, none has an even line), and by 19 or more in
   * all 400 pairs of bright ones.
   */
  lines: 2,
  step: 10,
  even: 4,
  within: 0.036,
  bar: 0.08,
  /** Two cells look the same: ΔE below this. A real hole is further from a piece that isn't in the table's own colour. */
  same: 4,
  /** One alone: this far from the colour of the cells beside it (ΔE), and this near that of one of the so many nearest holes, or of the table there. */
  apart: 15,
  near: 5,
  asNear: 3.5,
};

/**
 * The missing pieces' sides, from the holes' outlines in the straightened puzzle (`data`, W × H,
 * nX × nY cells). Where a hole borders a piece still in place, that piece's knob either reaches
 * into the hole (the missing piece had a knob in: 'b') or the hole reaches into it (knob out:
 * 't'). The side's true line is first found from the table edge away from the knob (the grid can
 * be a tenth of a piece off), then two boxes on the knob's axis are compared: table just outside
 * the line = knob out; piece just inside = knob in.
 */
function holeSides(
  data: Uint8ClampedArray,
  W: number,
  H: number,
  nX: number,
  nY: number,
  /** By cell number: the table's colour in each gap. */
  gaps: Map<number, Lab>,
): string[] {
  const cw = W / nX;
  const ch = H / nY;
  const cells = [...gaps].sort((a, b) => a[0] - b[0]).map(([n, lab]) => ({ i: n % nX, j: Math.floor(n / nX), lab }));
  return cells.map(({ i, j, lab }) => {
    const table = (x: number, y: number): number | null => {
      const X = Math.round(x);
      const Y = Math.round(y);
      if (X < 0 || Y < 0 || X >= W || Y >= H) return null;
      const k = (Y * W + X) * 4;
      return deltaE(rgbToLab(data[k]!, data[k + 1]!, data[k + 2]!), lab) < GAP_PIXEL_DELTA_E ? 1 : 0;
    };
    return [0, 1, 2, 3]
      .map((d) => {
        const [di, dj] = [
          [0, -1],
          [1, 0],
          [0, 1],
          [-1, 0],
        ][d]!;
        const ni = i + di!;
        const nj = j + dj!;
        if (ni < 0 || nj < 0 || ni >= nX || nj >= nY) return 'f';
        if (gaps.has(nj * nX + ni)) return 'o';
        // Side middle, outward normal and the side's direction, in px; sizes across and along.
        const sN = d % 2 ? cw : ch;
        const sL = d % 2 ? ch : cw;
        const mx = (i + 0.5 + di! * 0.5) * cw;
        const my = (j + 0.5 + dj! * 0.5) * ch;
        const at = (t: number, u: number): number | null => table(mx + di! * t * sN - dj! * u * sL, my + dj! * t * sN + di! * u * sL);
        // The line: along normals away from the knob, how far the table reaches.
        const edges: number[] = [];
        for (const u of [-0.34, -0.28, 0.28, 0.34]) {
          let n = 0;
          let tab = 0;
          for (let t = -0.25; t <= 0.25; t += 0.01) {
            const v = at(t, u);
            if (v === null) continue;
            n++;
            tab += v;
          }
          if (n > 30) edges.push(-0.25 + (tab / n) * 0.5);
        }
        if (edges.length < 2) return '?';
        edges.sort((a, b) => a - b);
        const t0 = Math.max(-0.15, Math.min(0.15, (edges[(edges.length - 1) >> 1]! + edges[edges.length >> 1]!) / 2));
        const share = (a: number, b: number): number => {
          let n = 0;
          let s = 0;
          for (let t = a; t <= b; t += 0.02)
            for (let u = -0.07; u <= 0.0701; u += 0.035) {
              const v = at(t0 + t, u);
              if (v === null) continue;
              n++;
              s += v;
            }
          return n ? s / n : 0;
        };
        const out = share(0.1, 0.3);
        const intrude = 1 - share(-0.3, -0.1);
        if (out > intrude + HOLE_SIDE_MARGIN) return 't';
        if (intrude > out + HOLE_SIDE_MARGIN) return 'b';
        return '?';
      })
      .join('');
  });
}

/** A hole side is read only when one kind's evidence (share of the box) beats the other's by this. */
const HOLE_SIDE_MARGIN = 0.2;

/**
 * The table-like part of the cell must be the table's colour and plain, together:
 * ΔE / GAP_DELTA_E + σ / GAP_SD < 1 (σ: 8-bit luma). Owner's photos: the 21 holes in IMG_9280
 * score 0.63–0.81 (ΔE ≤ 2.4, σ 2–8 with the hole edges' shadows); white and pale-blue print on
 * IMG_9272 / IMG_9280 ≥ 1.5 (ΔE 4–11).
 */
const GAP_DELTA_E = 5;
const GAP_SD = 12;
/** Table-like pixels (ΔE from the table below this) must be at least this share of the cell's middle. */
const GAP_PIXEL_DELTA_E = 15;
const GAP_SHARE = 0.55;

interface Ring {
  /** The table's median colour. */
  lab: Lab;
  /** How bright it gets (L; 9 of 10 places are less bright). */
  bright: number;
  /**
   * Its colour at a place of the puzzle (0–1 across and down), were there a hole: from what is left and right of it, and from what is above
   * and below, where the photo shows both. The light can fall off either way.
   */
  through: (u: number, v: number) => Lab[];
}

/** The table round the puzzle, in a ring 2–5 % of its size outside its corners. */
function ringLab(rgba: PixelBuffer, c: Point[]): Ring | null {
  const cx = (c[0]![0] + c[1]![0] + c[2]![0] + c[3]![0]) / 4;
  const cy = (c[0]![1] + c[1]![1] + c[2]![1] + c[3]![1]) / 4;
  type Seen = { rgb: [number, number, number]; e: number; t: number };
  const seen: Seen[] = [];
  for (let e = 0; e < 4; e++) {
    const a = c[e]!;
    const b = c[(e + 1) % 4]!;
    for (let t = 0.1; t <= 0.9; t += 0.02)
      for (const f of [1.03, 1.05]) {
        const x = Math.round(cx + (a[0] + t * (b[0] - a[0]) - cx) * f);
        const y = Math.round(cy + (a[1] + t * (b[1] - a[1]) - cy) * f);
        if (x < 0 || y < 0 || x >= rgba.width || y >= rgba.height) continue;
        const k = y * rgba.stride + x * 4;
        seen.push({ rgb: [rgba.data[k]!, rgba.data[k + 1]!, rgba.data[k + 2]!], e, t });
      }
  }
  if (seen.length < 20) return null;
  const usual = (of: Seen[]): Lab => {
    const med = (i: 0 | 1 | 2) => of.map((q) => q.rgb[i]).sort((p, q) => p - q)[of.length >> 1]!;
    return rgbToLab(med(0), med(1), med(2));
  };
  const lab = usual(seen);
  // Only what has the table's tint: not the floor, nor a thing lying there.
  const light = seen.map((q) => rgbToLab(...q.rgb)).filter((q) => Math.hypot(q[1] - lab[1], q[2] - lab[2]) <= HOLE.tint);
  const L = light.map((q) => q[0]).sort((p, q) => p - q);
  return {
    lab,
    bright: L[Math.floor(0.9 * L.length)] ?? lab[0],
    through: (u, v) => {
      const [above, right, below, left] = [u, v, 1 - u, 1 - v].map((at, e) => {
        const near = seen.filter((q) => q.e === e && Math.abs(q.t - Math.max(0.1, Math.min(0.9, at))) <= 0.05);
        return near.length >= 5 ? usual(near) : null;
      });
      const mix = (a: Lab | null | undefined, z: Lab | null | undefined, t: number): Lab[] => (a && z ? [a.map((q, i) => q * (1 - t) + z[i]! * t) as Lab] : []);
      return [...mix(left, right, u), ...mix(above, below, v)];
    },
  };
}
