/**
 * The finished puzzle found by its net of seams (M10 part 11).
 *
 * The usual way (assembledGrid.ts puzzleQuad) starts from the area of joined pieces that the piece finder sees by its colours. A puzzle with
 * a big pale sky has the table's colours in much of it, so that area ends somewhere below the sky. Here colours don't matter: a table is
 * smooth over wide stretches, and in a puzzle there is a seam at least every piece, whatever its print. So what is smooth over a wide
 * stretch is table, and the big area shut in by it, with four straight sides, may be the puzzle. Whether it is one, its rows and columns
 * tell (readAssembledGrid).
 */
import type { PixelBuffer } from './frameAnalyser';
import { cvGuard, type Cv } from './loadCv';
import { withScope, type CvScope } from './scope';

type Point = [number, number];
// OpenCV.js has no types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mat = any;

export const NET = {
  /** Longer side of the copy it works on (px). */
  size: 1600,
  /** A line: this much darker than what is on both sides of it (levels), or a step of this much in one colour. */
  dark: 9,
  step: 26,
  /** The rest in pieces (their size from the puzzle's share of the photo). Specks smaller than this are dust and no line. */
  speck: 0.2,
  /** Smooth: a disc of this radius fits in without a line. Table: such a stretch of so many pieces' area. */
  brush: 0.13,
  table: 2.5,
  /** Or a straight stretch without a line, this long: a narrow strip of table between the puzzle and the table's edge. Up to `turn` degrees askew. */
  run: 3,
  turn: 12,
  turnStep: 3,
  /** Of the table, what counts: areas of this many pieces, or this long. Smaller ones are holes in the puzzle. */
  outer: 60,
  long: 10,
  /** The puzzle hangs on other things by narrow bridges: cut where it is narrower than twice this. */
  bridge: 0.8,
  /** At least this share of the photo, and hardly any of its border at the photo's edge (share of the photo's side). */
  least: 0.15,
  edge: 0.1,
  /** A point of the outline lies on a side within this (pieces), a side leans at most this much (slope), and so many lines are tried for each. */
  near: 0.08,
  lean: 0.27,
  tries: 1500,
} as const;

/** The four corners (photo px) of what may be the finished puzzle of about `pieceCount` pieces, or null. */
export function puzzleByNet(cv: Cv, rgba: PixelBuffer, pieceCount: number): Point[] | null {
  return cvGuard(cv, () => {
    const k = Math.max(1, Math.max(rgba.width, rgba.height) / NET.size);
    const w = Math.round(rgba.width / k);
    const h = Math.round(rgba.height / k);
    const lines = withScope((s) => lineMap(cv, s, rgba, w, h));
    // How big a piece is depends on how much of the photo the puzzle fills: half of it at first, then what was found.
    let side = Math.sqrt((0.5 * w * h) / Math.max(1, pieceCount));
    for (let round = 0; round < 2; round++) {
      const part = enclosed(cv, lines, w, h, side);
      if (!part) return null;
      const found = Math.sqrt(part.area / pieceCount);
      if (round === 0 && Math.abs(found / side - 1) > 0.2) {
        side = found;
        continue;
      }
      return fourSides(part.outline, NET.near * side)?.map(([x, y]): Point => [(x + 0.5) * k - 0.5, (y + 0.5) * k - 0.5]) ?? null;
    }
    return null;
  });
}

/** 1 = on a line: a thin dark one, or a step in some colour. */
function lineMap(cv: Cv, s: CvScope, rgba: PixelBuffer, w: number, h: number): Uint8Array {
  const small = s.keep(new cv.Mat());
  const full = new cv.Mat(rgba.height, rgba.width, cv.CV_8UC4);
  try {
    const row = rgba.width * 4;
    if (rgba.stride === row) full.data.set(rgba.data.subarray(0, row * rgba.height));
    else for (let y = 0; y < rgba.height; y++) full.data.set(rgba.data.subarray(y * rgba.stride, y * rgba.stride + row), y * row);
    cv.resize(full, small, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
  } finally {
    full.delete();
  }
  const gray = s.keep(new cv.Mat());
  cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
  const hat = s.keep(new cv.Mat());
  cv.morphologyEx(gray, hat, cv.MORPH_BLACKHAT, s.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(9, 9))));
  const step = s.keep(new cv.Mat());
  cv.morphologyEx(small, step, cv.MORPH_GRADIENT, s.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3))));
  const out = new Uint8Array(w * h);
  // (No Mat is made from here on.)
  const a = hat.data as Uint8Array;
  const b = step.data as Uint8Array;
  for (let p = 0, q = 0; p < out.length; p++, q += 4) if (a[p]! >= NET.dark || b[q]! >= NET.step || b[q + 1]! >= NET.step || b[q + 2]! >= NET.step) out[p] = 1;
  return out;
}

// Everything read from OpenCV is copied at once: its memory can grow with the next Mat, and a view of the old one is empty then.

/** A mask of the photo's copy: 255 where `is` holds. */
function maskOf(w: number, h: number, is: (p: number) => boolean): Uint8Array {
  const data = new Uint8Array(w * h);
  for (let p = 0; p < data.length; p++) if (is(p)) data[p] = 255;
  return data;
}

function toMat(cv: Cv, s: CvScope, mask: Uint8Array, w: number, h: number): Mat {
  const mat = s.keep(new cv.Mat(h, w, cv.CV_8UC1));
  mat.data.set(mask);
  return mat;
}

/** The connected areas of a mask: each pixel's number, and per number [x, y, width, height, area]. */
function areas(cv: Cv, mask: Uint8Array, w: number, h: number, by: 4 | 8): { of: Int32Array; stats: Int32Array; n: number } {
  return withScope((s) => {
    const labels = s.keep(new cv.Mat());
    const stats = s.keep(new cv.Mat());
    const n = cv.connectedComponentsWithStats(toMat(cv, s, mask, w, h), labels, stats, s.keep(new cv.Mat()), by) as number;
    return { of: (labels.data32S as Int32Array).slice(), stats: (stats.data32S as Int32Array).slice(), n };
  });
}

/** For each area's number, whether `is` holds for it: [width, height, area]. */
const which = (stats: Int32Array, n: number, is: (width: number, height: number, area: number) => boolean): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (i > 0 && is(stats[i * 5 + 2]!, stats[i * 5 + 3]!, stats[i * 5 + 4]!) ? 1 : 0));

/** Distance of each pixel where the mask is set to the nearest one where it isn't. */
function distance(cv: Cv, mask: Uint8Array, w: number, h: number): Float32Array {
  return withScope((s) => {
    const d = s.keep(new cv.Mat());
    cv.distanceTransform(toMat(cv, s, mask, w, h), d, cv.DIST_L2, 3);
    return (d.data32F as Float32Array).slice();
  });
}

/** The biggest area shut in by wide stretches of smooth table, away from the photo's edge: its outline and size (px of the copy). */
function enclosed(cv: Cv, lines: Uint8Array, w: number, h: number, side: number): { outline: number[]; area: number } | null {
  const dust = areas(cv, lines, w, h, 8);
  const speck = which(dust.stats, dust.n, (width, height) => Math.max(width, height) < NET.speck * side);
  const free = maskOf(w, h, (p) => !lines[p] || speck[dust.of[p]!] !== 0);
  // Wide stretches: where a disc fits in and how far it can go, then grown back by the disc.
  const r = NET.brush * side;
  const room = distance(cv, free, w, h);
  const middle = areas(
    cv,
    maskOf(w, h, (p) => room[p]! >= r),
    w,
    h,
    4,
  );
  const wide = which(middle.stats, middle.n, (_w, _h, area) => area >= NET.table * side * side);
  const off = distance(
    cv,
    maskOf(w, h, (p) => !wide[middle.of[p]!]),
    w,
    h,
  );
  const table = maskOf(w, h, (p) => off[p]! <= r);
  // First without the narrow strips; they take longer to look for, and are needed only where the puzzle lies near the table's edge.
  const first = shutIn(cv, table, w, h, side);
  if (first !== 'at the edge') return first;
  addStrips(free, table, w, h, side);
  const second = shutIn(cv, table, w, h, side);
  return second === 'at the edge' ? null : second;
}

/** Adds to the table every straight stretch without a line that is NET.run pieces long: rows and columns, also a little askew. */
function addStrips(free: Uint8Array, table: Uint8Array, w: number, h: number, side: number): void {
  const need = Math.round(NET.run * side);
  for (let deg = -NET.turn; deg <= NET.turn; deg += NET.turnStep)
    for (const across of [true, false]) {
      const [A, B] = across ? [w, h] : [h, w];
      const [da, db] = across ? [1, w] : [w, 1];
      const tan = Math.tan((deg * Math.PI) / 180);
      const shift = Int32Array.from({ length: A }, (_, a) => Math.round((a - A / 2) * tan));
      const reach = Math.ceil((Math.abs(tan) * A) / 2) + 1;
      for (let b = -reach; b < B + reach; b++) {
        let from = -1;
        for (let a = 0; a <= A; a++) {
          const at = a < A ? b + shift[a]! : -1;
          if (at >= 0 && at < B && free[a * da + at * db]) {
            if (from < 0) from = a;
          } else if (from >= 0) {
            if (a - from >= need) for (let q = from; q < a; q++) table[q * da + (b + shift[q]!) * db] = 255;
            from = -1;
          }
        }
      }
    }
}

/**
 * What the table shuts in: narrow bridges to other things cut, not at the photo's edge, and big enough. The biggest such area; 'at the edge'
 * when only areas that run along the photo's edge are as big: the puzzle can be a part of one.
 */
function shutIn(cv: Cv, table: Uint8Array, w: number, h: number, side: number): { outline: number[]; area: number } | null | 'at the edge' {
  const n = w * h;
  const t = areas(cv, table, w, h, 4);
  const outer = which(t.stats, t.n, (width, height, area) => area >= NET.outer * side * side || Math.max(width, height) >= NET.long * side);
  const rest = maskOf(w, h, (p) => !outer[t.of[p]!]);
  const deep = distance(cv, rest, w, h);
  const cut = NET.bridge * side;
  const inner = areas(
    cv,
    maskOf(w, h, (p) => deep[p]! > cut),
    w,
    h,
    4,
  );
  const big = Array.from({ length: inner.n - 1 }, (_, i) => i + 1)
    .filter((i) => inner.stats[i * 5 + 4]! >= 0.5 * NET.least * n)
    .sort((a, b) => inner.stats[b * 5 + 4]! - inner.stats[a * 5 + 4]!);
  let atEdge = false;
  for (const i of big) {
    const off = distance(
      cv,
      maskOf(w, h, (p) => inner.of[p] !== i),
      w,
      h,
    );
    const found = outlineOf(
      cv,
      maskOf(w, h, (p) => off[p]! <= cut + 1 && rest[p] !== 0),
      w,
      h,
    );
    if (!found || found.area < NET.least * n) continue;
    if (found.atEdge < NET.edge * Math.sqrt(n)) return found;
    atEdge = true;
  }
  return atEdge ? 'at the edge' : null;
}

/** The outline of a mask's biggest area, how big it is, and how much of the outline runs along the photo's edge. */
function outlineOf(cv: Cv, mask: Uint8Array, w: number, h: number): { outline: number[]; area: number; atEdge: number } | null {
  return withScope((s) => {
    const all = s.keep(new cv.MatVector());
    cv.findContours(toMat(cv, s, mask, w, h), all, s.keep(new cv.Mat()), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    let outline: number[] = [];
    let area = 0;
    for (let i = 0; i < all.size(); i++) {
      const c = s.keep(all.get(i));
      const a = cv.contourArea(c) as number;
      if (a > area) [outline, area] = [Array.from(c.data32S as Int32Array), a];
    }
    if (!outline.length) return null;
    let atEdge = 0;
    for (let i = 0; i < outline.length; i += 2) if (outline[i]! < 3 || outline[i + 1]! < 3 || outline[i]! > w - 4 || outline[i + 1]! > h - 4) atEdge++;
    return { outline, area, atEdge };
  });
}

/**
 * Four corners from the four straight lines that most of an outline lies on, one for each side. A loose piece that touches the puzzle makes a
 * bump, and missing corner pieces a notch: they lie on none of these lines.
 */
export function fourSides(outline: number[], near: number): Point[] | null {
  const n = Math.min(800, outline.length / 2);
  if (n < 40) return null;
  const pts = Array.from({ length: n }, (_, i): Point => {
    const k = Math.floor((i * outline.length) / 2 / n);
    return [outline[2 * k]!, outline[2 * k + 1]!];
  });
  // The outline's own tilt: the turned box round it with the smallest area.
  let turn = 0;
  let least = Infinity;
  for (let deg = -45; deg < 45; deg += 0.5) {
    const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    let [u0, u1, v0, v1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y] of pts) {
      const [u, v] = [c * x + s * y, c * y - s * x];
      [u0, u1, v0, v1] = [Math.min(u0, u), Math.max(u1, u), Math.min(v0, v), Math.max(v1, v)];
    }
    if ((u1 - u0) * (v1 - v0) < least) [least, turn] = [(u1 - u0) * (v1 - v0), (deg * Math.PI) / 180];
  }
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  const own = pts.map(([x, y]): Point => [c * x + s * y, c * y - s * x]);
  const mid = [0, 1].map((i) => {
    const all = own.map((p) => p[i]!);
    return (Math.min(...all) + Math.max(...all)) / 2;
  });
  // Top, right, bottom, left: across = a + b × along.
  const sides = [
    { along: 0, low: true },
    { along: 1, low: false },
    { along: 0, low: false },
    { along: 1, low: true },
  ].map(({ along, low }) => {
    const at = own.filter((p) => p[1 - along]! < mid[1 - along]! === low).map((p): Point => [p[along]!, p[1 - along]!]);
    return bestLine(at, near);
  });
  if (sides.some((q) => !q)) return null;
  const [top, right, bottom, left] = sides as Array<{ a: number; b: number }>;
  const meet = (h: { a: number; b: number }, v: { a: number; b: number }): Point => {
    const y = (h.a + h.b * v.a) / (1 - h.b * v.b);
    const x = v.a + v.b * y;
    return [c * x - s * y, s * x + c * y];
  };
  return [meet(top!, left!), meet(top!, right!), meet(bottom!, right!), meet(bottom!, left!)];
}

/** The line (across = a + b × along) with the most points within `near` of it, fitted to those. */
function bestLine(pts: Point[], near: number): { a: number; b: number } | null {
  if (pts.length < 10) return null;
  const xs = pts.map((p) => p[0]);
  const far = 0.25 * (Math.max(...xs) - Math.min(...xs));
  let seed = 1;
  const pick = () => pts[(seed = (seed * 16807) % 2147483647) % pts.length]!;
  const on = (a: number, b: number) => pts.filter(([x, y]) => Math.abs(y - a - b * x) <= near);
  let best: Point[] = [];
  let line: { a: number; b: number } | null = null;
  for (let t = 0; t < NET.tries; t++) {
    const [p, q] = [pick(), pick()];
    if (Math.abs(p[0] - q[0]) < far) continue;
    const b = (q[1] - p[1]) / (q[0] - p[0]);
    if (Math.abs(b) > NET.lean) continue;
    const a = p[1] - b * p[0];
    let many = 0;
    for (const [x, y] of pts) if (Math.abs(y - a - b * x) <= near) many++;
    if (many > best.length) [best, line] = [on(a, b), { a, b }];
  }
  for (let round = 0; line && round < 3 && best.length >= 10; round++) {
    const mx = best.reduce((sum, p) => sum + p[0], 0) / best.length;
    const my = best.reduce((sum, p) => sum + p[1], 0) / best.length;
    const b =
      best.reduce((sum, p) => sum + (p[0] - mx) * (p[1] - my), 0) /
      Math.max(
        1e-9,
        best.reduce((sum, p) => sum + (p[0] - mx) ** 2, 0),
      );
    line = { a: my - b * mx, b };
    best = on(line.a, line.b);
  }
  return line;
}
