/**
 * The detailed shape of the empty spots: in the last stage of a puzzle the leftover pieces often
 * show nothing but plain sky, and knob or hollow alone (openSpots.ts) leaves most of them several spots.
 * But no two pieces are cut alike: where a knob sits, how big it is and how it leans, how wide and
 * high the piece is.
 *
 * - `holeRims`: the rim of every hole in the straightened photo of the puzzle, side by side, where a
 *   piece still in place borders it (nothing can be said about a side that another hole borders).
 * - `pieceRim`: a loose piece's outline, side by side, turned as its patch is.
 * - `rimDistance`: how far the two are from each other (mm) once the piece is laid into the hole.
 *
 * Between a piece's printed face and its neighbour's there is a gap all round (the edges are pressed
 * round by the cutting die), so a hole is up to 0.7 mm wider than its piece (RIM_SCORE.gaps); that is allowed for.
 */
import type { Rim, Vec2 } from '../project/types';
import { bestAssignment } from './assign';
import { deltaE, rgbToLab } from './tableModel';

type Lab = [number, number, number];

export const RIM = {
  /** A hole's rim is given in this many units per cell (the mean of a cell's width and height). */
  unit: 200,
  /** Points kept per side of a piece, and at most per side of a hole. */
  perSide: 32,
  perHoleSide: 48,
  /** A side of a hole is known when at least this much of its rim was found (cells). */
  leastRim: 0.6,
  /** Points farther apart than this (mm) all count the same. */
  capMm: 1.2,
  /** The pieces' scale and the photo of the puzzle's may differ by this share. */
  scale: 0.08,
  /** What differs from the table by more than this (ΔE) is the piece beside the hole, if it isn't a pale one: a shadow differs by less. */
  other: 25,
  /** With fewer sides than this that border a piece in place, a hole's rim says too little. */
  minSides: 2,
};

/** How far outside and inside the side's line the rim is looked for (cells). */
const REACH = 0.42;
/** Away from the knob (this far from the side's middle, cells) the rim lies this near the side's line: what is farther out belongs to other pieces. */
const KNOB_WITHIN = 0.36;
const LINE_WITHIN = 0.13;

/** The colour of a piece's middle, and whether it is all of one colour. */
export interface Middle {
  lab: Lab;
  plain: boolean;
}

/** The middle of the cell (i, j) of the straightened puzzle. */
export function cellMiddle(data: Uint8ClampedArray, W: number, cw: number, ch: number, i: number, j: number): Middle {
  const v: Lab[] = [];
  for (let y = Math.round((j + 0.38) * ch); y < (j + 0.62) * ch; y += 3)
    for (let x = Math.round((i + 0.38) * cw); x < (i + 0.62) * cw; x += 3) {
      const k = (y * W + x) * 4;
      v.push(rgbToLab(data[k]!, data[k + 1]!, data[k + 2]!));
    }
  const lab = [0, 1, 2].map((c) => v.map((l) => l[c]!).sort((a, b) => a - b)[v.length >> 1]!) as Lab;
  // The seams round its hollows can reach into the middle: thin and dark, no print.
  const seams = v.filter((l) => l[0] < lab[0] - PLAIN).length;
  return { lab, plain: seams < 0.45 * v.length && v.filter((l) => deltaE(l, lab) < PLAIN).length > 0.85 * (v.length - seams) };
}
/** A piece's middle is plain when it differs from its usual colour by less than this (ΔE). */
const PLAIN = 7;

/** The colours a side's rim is told apart by: how much like the piece beside the hole (1) or the table in it (0) a place is. */
export function likePiece(hole: Lab, { lab: piece, plain }: Middle, most = OTHER): (p: Lab) => number {
  const d: Lab = [piece[0] - hole[0], piece[1] - hole[1], piece[2] - hole[2]];
  const far = Math.hypot(...d);
  // A piece with a print, or in quite another colour: whatever isn't the table is the piece.
  if (!plain || far > PALE || far < 1) return (p) => deltaE(p, hole) / (2 * Math.max(LEAST, Math.min(most, far / 2)));
  // A pale piece on a pale table: how far the way from the one to the other; the dark gap and the shadow beside the piece aren't it.
  const low = Math.min(hole[0], piece[0]) - SHADE.from;
  return (p) => ((p[0] - hole[0]) * d[0] + (p[1] - hole[1]) * d[1] + (p[2] - hole[2]) * d[2]) / (far * far) - Math.max(0, low - p[0]) * SHADE.by;
}
/** Up to this difference (ΔE) a piece counts as near the table's colour; and what differs by this from the table is no table. */
const PALE = 30;
const OTHER = 15;
/** On a pale table what is darker than both the table and the piece is the gap between them, or a shadow. */
export const SHADE = { from: 1, by: 0.035 };
const LEAST = 5;

/**
 * The holes' rims in the straightened puzzle (`data`, W × H, nX × nY cells). `gaps`: by cell number, the table's
 * colour in each hole. In the same order as the sorted cell numbers.
 */
export function holeRims(data: Uint8ClampedArray, W: number, H: number, nX: number, nY: number, gaps: Map<number, Lab>): Rim[] {
  const cw = W / nX;
  const ch = H / nY;
  const unit = RIM.unit / Math.sqrt(cw * ch);
  return [...gaps]
    .sort((a, b) => a[0] - b[0])
    .map(([n, lab]) => {
      const i = n % nX;
      const j = Math.floor(n / nX);
      const rim: Rim = [[], [], [], []];
      // The cell and as much round it as the knobs reach.
      const x0 = Math.floor((i - 0.5) * cw);
      const y0 = Math.floor((j - 0.5) * ch);
      const w = Math.ceil(2 * cw);
      const h = Math.ceil(2 * ch);
      const like = [0, 1, 2, 3].map((e) => {
        const a = i + [0, 1, 0, -1][e]!;
        const b = j + [-1, 0, 1, 0][e]!;
        return a < 0 || b < 0 || a >= nX || b >= nY || gaps.has(b * nX + a) ? null : likePiece(lab, cellMiddle(data, W, cw, ch, a, b), RIM.other);
      });
      if (like.filter(Boolean).length < RIM.minSides) return rim;
      // Each place is judged by the piece on the side it is nearest to.
      const labs = new Float32Array(w * h * 3);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const k = (Math.max(0, Math.min(H - 1, y0 + y)) * W + Math.max(0, Math.min(W - 1, x0 + x))) * 4;
          labs.set(rgbToLab(data[k]!, data[k + 1]!, data[k + 2]!), (y * w + x) * 3);
        }
      // Photos keep colour at half the size of brightness, and with more noise: the mean of 3 × 3.
      const labAt = (x: number, y: number): Lab => {
        let a = 0;
        let b = 0;
        let m = 0;
        for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++)
          for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
            const k = (v * w + u) * 3;
            a += labs[k + 1]!;
            b += labs[k + 2]!;
            m++;
          }
        return [labs[(y * w + x) * 3]!, a / m, b / m];
      };
      const sideOf = new Int8Array(w * h);
      const f = new Float32Array(w * h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const u = (x0 + x + 0.5) / cw - i - 0.5;
          const v = (y0 + y + 0.5) / ch - j - 0.5;
          const e = Math.abs(u) > Math.abs(v) ? (u > 0 ? 1 : 3) : v > 0 ? 2 : 0;
          sideOf[y * w + x] = e;
          const out = Math.max(Math.abs(u), Math.abs(v)) - 0.5;
          const fn = like[e];
          const X = x0 + x;
          const Y = y0 + y;
          // Beside another hole nothing is known: open.
          f[y * w + x] = X < 0 || Y < 0 || X >= W || Y >= H ? 0 : fn ? (out > REACH ? 1 : fn(labAt(x, y))) : 0;
        }
      const beyond = (x: number, y: number) => {
        const u = Math.abs((x0 + x + 0.5) / cw - i - 0.5);
        const v = Math.abs((y0 + y + 0.5) / ch - j - 0.5);
        return Math.max(u, v) - 0.5 > REACH && like[sideOf[y * w + x]!] !== null;
      };
      // The pieces beside it: what is reached from beyond the knobs (a shadow on the table can be as pale as a piece) …
      const piece = grown(
        reached(
          whole(f, w, h, 1, (v) => v >= 0.5),
          w,
          h,
          beyond,
        ),
        w,
        h,
        1,
      );
      // … and the hole: what is reached from its middle through more than a seam's width.
      const r = Math.max(1, Math.round(0.025 * Math.min(cw, ch)));
      const hole = grown(
        reached(
          whole(piece, w, h, r, (v) => !v),
          w,
          h,
          (x, y) => Math.abs(x - w / 2) < 0.1 * cw && Math.abs(y - h / 2) < 0.1 * ch,
        ),
        w,
        h,
        r + 2,
      );
      // The rim: where it goes over from the one to the other, between two pixels.
      for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++)
          for (const [a, b] of [
            [1, 0],
            [0, 1],
          ] as const) {
            const p = y * w + x;
            const q = (y + b) * w + x + a;
            if (piece[p] === piece[q] || !hole[p] || !hole[q] || sideOf[p] !== sideOf[q] || !like[sideOf[p]!]) continue;
            const s = f[p]! - 0.5;
            const t = f[q]! - 0.5;
            const k = s >= 0 === t >= 0 ? 0.5 : s / (s - t);
            const X = x0 + x + 0.5 + a * k - (i + 0.5) * cw;
            const Y = y0 + y + 0.5 + b * k - (j + 0.5) * ch;
            const [across, along] = sideOf[p]! % 2 ? [Math.abs(X) / cw - 0.5, Math.abs(Y) / ch] : [Math.abs(Y) / ch - 0.5, Math.abs(X) / cw];
            if (across > (along > KNOB_WITHIN ? LINE_WITHIN : REACH - 0.02) || along > 0.52) continue;
            rim[sideOf[p]!]!.push(Math.round(X * unit), Math.round(Y * unit));
          }
      return rim.map((p) => (p.length / 2 < RIM.leastRim * Math.sqrt(cw * ch) ? [] : thinned(p, RIM.perHoleSide))) as Rim;
    });
}

/** At most `most` of the points, evenly. */
function thinned(p: number[], most: number): number[] {
  const n = p.length / 2;
  if (n <= most) return p;
  return Array.from({ length: most }, (_, k) => 2 * Math.floor((k * n) / most)).flatMap((i) => [p[i]!, p[i + 1]!]);
}

/** Where all of the (2 r + 1)² places round one are so. */
function whole(v: ArrayLike<number>, w: number, h: number, r: number, is: (v: number) => boolean): Uint8Array {
  const sum = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      sum[(y + 1) * (w + 1) + x + 1] = (is(v[y * w + x]!) ? 0 : 1) + sum[y * (w + 1) + x + 1]! + sum[(y + 1) * (w + 1) + x]! - sum[y * (w + 1) + x]!;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [x0, y0, x1, y1] = [Math.max(0, x - r), Math.max(0, y - r), Math.min(w, x + r + 1), Math.min(h, y + r + 1)];
      out[y * w + x] = sum[y1 * (w + 1) + x1]! - sum[y0 * (w + 1) + x1]! - sum[y1 * (w + 1) + x0]! + sum[y0 * (w + 1) + x0]! ? 0 : 1;
    }
  return out;
}

/** What of `m` hangs together with the places where it starts. */
function reached(m: Uint8Array, w: number, h: number, start: (x: number, y: number) => boolean): Uint8Array {
  const out = new Uint8Array(w * h);
  const stack: number[] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (m[y * w + x] && start(x, y)) {
        out[y * w + x] = 1;
        stack.push(y * w + x);
      }
  while (stack.length) {
    const p = stack.pop()!;
    const x = p % w;
    for (const q of [x + 1 < w ? p + 1 : -1, x ? p - 1 : -1, p + w, p - w]) {
      if (q < 0 || q >= w * h || out[q] || !m[q]) continue;
      out[q] = 1;
      stack.push(q);
    }
  }
  return out;
}

/** `m` and all places within r of it (a square). */
function grown(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const free = whole(m, w, h, r, (v) => !v);
  return free.map((v) => (v ? 0 : 1));
}

/** A rim turned `t` quarter turns clockwise: the side that faced d now faces d + t. */
export function turnRim(rim: Rim, t: number): Rim {
  const q = ((t % 4) + 4) % 4;
  const turned = (p: number[]): number[] => {
    const o = new Array<number>(p.length);
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i]!;
      const y = p[i + 1]!;
      [o[i], o[i + 1]] = q === 1 ? [-y, x] : q === 2 ? [-x, -y] : q === 3 ? [y, -x] : [x, y];
    }
    return o;
  };
  return [0, 1, 2, 3].map((e) => turned(rim[(e - q + 4) % 4]!)) as Rim;
}

/** A piece's rim is kept in this many parts of a mm. */
const KEPT = 50;

/**
 * A piece's rim from its outline and its four corners (mm; the corners clockwise on screen from the patch's top left, as shape
 * reading gives them), in 1/KEPT mm: side k (from corner k to the next) is side k of the patch.
 */
export function pieceRim(outline: ArrayLike<number>, corners: Vec2[]): Rim | null {
  const m = outline.length / 2;
  if (m < 8 || corners.length !== 4) return null;
  let area = 0;
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    area += outline[2 * i]! * outline[2 * j + 1]! - outline[2 * j]! * outline[2 * i + 1]!;
  }
  const at = (i: number): Vec2 => {
    const k = area > 0 ? ((i % m) + m) % m : m - 1 - (((i % m) + m) % m);
    return [outline[2 * k]!, outline[2 * k + 1]!];
  };
  // Where the corners lie on the outline.
  const idx = corners.map(([x, y]) => {
    let b = 0;
    let bd = Infinity;
    for (let i = 0; i < m; i++) {
      const [px, py] = at(i);
      const d = Math.hypot(px - x, py - y);
      if (d < bd) [b, bd] = [i, d];
    }
    return b;
  });
  const cx = corners.reduce((s, c) => s + c[0], 0) / 4;
  const cy = corners.reduce((s, c) => s + c[1], 0) / 4;
  const [c0, c1, c2, c3] = corners as [Vec2, Vec2, Vec2, Vec2];
  const th = Math.atan2(c1[1] - c0[1] + c2[1] - c3[1], c1[0] - c0[0] + c2[0] - c3[0]);
  const co = Math.cos(th);
  const si = Math.sin(th);
  const rim: Rim = [[], [], [], []];
  for (let k = 0; k < 4; k++) {
    const a = idx[k]!;
    const n = (idx[(k + 1) % 4]! - a + m) % m;
    if (n < 2) return null;
    const pts = Array.from({ length: n + 1 }, (_, i) => at(a + i));
    const cum = [0];
    for (let i = 1; i <= n; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
    let s = 0;
    for (let i = 0; i < RIM.perSide; i++) {
      const t = ((i + 0.5) / RIM.perSide) * cum[n]!;
      while (s < n - 1 && cum[s + 1]! < t) s++;
      const u = (t - cum[s]!) / Math.max(1e-9, cum[s + 1]! - cum[s]!);
      const x = pts[s]![0] + u * (pts[s + 1]![0] - pts[s]![0]) - cx;
      const y = pts[s]![1] + u * (pts[s + 1]![1] - pts[s]![1]) - cy;
      rim[k]!.push(Math.round((co * x + si * y) * KEPT), Math.round((-si * x + co * y) * KEPT));
    }
  }
  return rim;
}

/** The nearest of many points (mm): each small square's is looked for once, when it is first asked for. */
class Nearest {
  private readonly n: number;
  private readonly at: Int32Array;
  constructor(
    readonly pts: Float64Array,
    private readonly step: number,
    private readonly reach: number,
  ) {
    this.n = Math.ceil((2 * reach) / step);
    this.at = new Int32Array(this.n * this.n).fill(-1);
  }
  /** Its place in `pts`, or −1 (too far out). */
  find(x: number, y: number): number {
    const { n, at, pts, step, reach } = this;
    const X = Math.floor((x + reach) / step);
    const Y = Math.floor((y + reach) / step);
    if (X < 0 || Y < 0 || X >= n || Y >= n) return -1;
    const c = Y * n + X;
    if (at[c]! >= 0) return at[c]!;
    const mx = (X + 0.5) * step - reach;
    const my = (Y + 0.5) * step - reach;
    let best = -1;
    let least = Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      const dx = pts[i]! - mx;
      const dy = pts[i + 1]! - my;
      const d = dx * dx + dy * dy;
      if (d < least) {
        least = d;
        best = i;
      }
    }
    at[c] = best;
    return best;
  }
}

/** A piece's rim made ready for `rimDistance`. */
export interface ReadyPiece {
  pts: Float64Array;
  near: Nearest;
  /** Points per side. */
  per: number;
}
/** A hole's rim made ready for `rimDistance`. */
export interface ReadyHole {
  pts: Float64Array;
  near: Nearest;
  /** Which sides have a rim. */
  known: boolean[];
}

/** The size of those squares, and how far from the middle it reaches (mm). */
const NEAR_MM = 0.3;
const REACH_MM = 24;

/** A piece's rim, wider by the gap round it. */
export function readyPiece(rim: Rim, gapMm: number): ReadyPiece {
  const all = rim.flat().map((v) => v / KEPT);
  const n = all.length / 2;
  const pts = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const a = (i + n - 2) % n;
    const b = (i + 2) % n;
    const tx = all[2 * b]! - all[2 * a]!;
    const ty = all[2 * b + 1]! - all[2 * a + 1]!;
    const l = Math.hypot(tx, ty) || 1;
    // Clockwise on screen: outwards is to the left of the way.
    pts[2 * i] = all[2 * i]! + (ty / l) * gapMm;
    pts[2 * i + 1] = all[2 * i + 1]! - (tx / l) * gapMm;
  }
  return { pts, near: new Nearest(pts, NEAR_MM, REACH_MM), per: n / 4 };
}

/** A hole's rim in mm (`cellMm`: the mean side of a cell). Null when too little of it is known. */
export function readyHole(rim: Rim, cellMm: number): ReadyHole | null {
  const known = rim.map((p) => p.length > 0);
  if (known.filter(Boolean).length < RIM.minSides) return null;
  const pts = Float64Array.from(rim.flat(), (v) => (v * cellMm) / RIM.unit);
  return { pts, near: new Nearest(pts, NEAR_MM, REACH_MM), known };
}

export interface RimFit {
  /** Mean distance between the two rims (mm). */
  mm: number;
  /** The piece's size against the hole's that fits best. */
  scale: number;
  /** How it lies then: turned (radians), and its middle from the cell's (mm). */
  at: [number, number, number];
}

/**
 * How well a piece turned `q` quarter turns clockwise fills a hole: it is moved, turned a little and sized (within RIM.scale of
 * `size`) until its rim lies nearest to the hole's, on the sides where that is known.
 */
export function rimDistance(piece: ReadyPiece, hole: ReadyHole, q: number, size = 1): RimFit {
  // From several places for a few steps with every third point, then on from the best two.
  const first = STARTS.map(([x, y]) => better(piece, hole, q, size, { mm: Infinity, scale: size, at: [(q * Math.PI) / 2, x, y] }, 6, 3, 3));
  first.sort((a, b) => a.mm - b.mm);
  const [a, b] = first.slice(0, 2).map((f) => (f.mm < HOPELESS_MM ? better(piece, hole, q, size, f, 24, 1.5, 1) : f)) as [RimFit, RimFit];
  return b.mm < a.mm ? b : a;
}

/** A piece this far off (mm) after the first steps isn't the one. */
const HOPELESS_MM = 0.9;

/** With each `every`-th point, up to `steps` steps, each to the best place, turn and size (least squares) for the points nearest to each other, none farther than `cap` mm. */
function better(piece: ReadyPiece, hole: ReadyHole, q: number, size: number, from: RimFit, steps: number, cap: number, every: number): RimFit {
  const { pts: P, per } = piece;
  const { pts: Q, known } = hole;
  const n = P.length / 2;
  let [th, x, y] = from.at;
  let s = from.scale;
  let mm = from.mm;
  for (let it = 0; ; it++) {
    const c = Math.cos(th);
    const d = Math.sin(th);
    let w = 0;
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    let sc = 0;
    let ss = 0;
    let aa = 0;
    const pair = (px: number, py: number, hx: number, hy: number) => {
      w++;
      ax += px;
      ay += py;
      bx += hx;
      by += hy;
      sc += px * hx + py * hy;
      ss += px * hy - py * hx;
      aa += px * px + py * py;
    };
    // From the piece to the hole, on the sides where its rim is known …
    let far1 = 0;
    let n1 = 0;
    for (let i = 0; i < n; i += every) {
      if (!known[(Math.floor(i / per) + q) % 4]) continue;
      const px = P[2 * i]!;
      const py = P[2 * i + 1]!;
      const X = s * (c * px - d * py) + x;
      const Y = s * (d * px + c * py) + y;
      const k = hole.near.find(X, Y);
      const dist = k < 0 ? Infinity : Math.hypot(Q[k]! - X, Q[k + 1]! - Y);
      far1 += Math.min(RIM.capMm, dist);
      n1++;
      if (dist < cap) pair(px, py, Q[k]!, Q[k + 1]!);
    }
    // … and from the hole to the piece.
    let far2 = 0;
    let n2 = 0;
    for (let i = 0; i < Q.length; i += 2 * every) {
      const X = (Q[i]! - x) / s;
      const Y = (Q[i + 1]! - y) / s;
      const px = c * X + d * Y;
      const py = -d * X + c * Y;
      const k = piece.near.find(px, py);
      const dist = k < 0 ? Infinity : s * Math.hypot(P[k]! - px, P[k + 1]! - py);
      far2 += Math.min(RIM.capMm, dist);
      n2++;
      if (dist < cap) pair(P[k]!, P[k + 1]!, Q[i]!, Q[i + 1]!);
    }
    const now = (far1 / Math.max(1, n1) + far2 / Math.max(1, n2)) / 2;
    const settled = it > 2 && mm - now < 0.002;
    mm = now;
    if (w < 12 || it >= steps || settled) break;
    ax /= w;
    ay /= w;
    bx /= w;
    by /= w;
    sc = sc / w - (ax * bx + ay * by);
    ss = ss / w - (ax * by - ay * bx);
    aa = aa / w - (ax * ax + ay * ay);
    th = Math.atan2(ss, sc);
    s = Math.max(size * (1 - RIM.scale), Math.min(size * (1 + RIM.scale), Math.hypot(sc, ss) / Math.max(1e-9, aa)));
    x = bx - s * (Math.cos(th) * ax - Math.sin(th) * ay);
    y = by - s * (Math.sin(th) * ax + Math.cos(th) * ay);
    // Pushed out of this hole, or into another turn.
    if (Math.hypot(x, y) > 5 || Math.cos(th - (q * Math.PI) / 2) < 0.94) return { mm: RIM.capMm, scale: s, at: [th, x, y] };
  }
  return { mm, scale: s, at: [th, x, y] };
}
/** Where the piece's middle is first laid, from the cell's (mm): the rows and columns of a real puzzle are uneven. */
const STARTS: Vec2[] = [
  [0, 0],
  [1.5, 1.5],
  [-1.5, 1.5],
  [1.5, -1.5],
  [-1.5, -1.5],
];

/** What the rims say about each piece at each spot. */
export const RIM_SCORE = {
  /** A cell's mean side (mm) the pieces' sizes are brought to. */
  cellMm: 18.6,
  /** The gap (mm) depends on how the edges were found, on the pieces' photo and on the puzzle's: the one of these is taken that fits best. */
  gaps: [0, 0.35, 0.7],
  /** A piece that doesn't belong in a hole lies about this far from its rim (mm), with 1, 2, 3 or 4 sides of the hole known … */
  strangerMm: [0.32, 0.52, 0.62, 0.7],
  /** … or as far as the middle one of at least this many pieces: a photo taken at a slant has all of them farther off. */
  enough: 8,
  /**
   * What each mm nearer or farther than that counts (in score units), with 1, 2, 3 or 4 sides known (one side alone is fitted
   * nearly as well by other pieces, moved and turned a little: it counts nothing), and how much it can count in all.
   */
  perMm: [0, 0.3, 0.7, 1],
  most: 0.3,
  /**
   * With very many pieces and spots only each piece's likeliest spots are looked at: by what else is known, and by where the knobs sit
   * (each mm that they are off counts `perKnobMm`). The gap is chosen with some of the pieces.
   */
  pairs: 3000,
  perKnobMm: 0.06,
  gapPieces: 16,
};

/** How far a side's knob or hollow reaches, and where along the side (mm, clockwise), or null: the point farthest from the side's line. */
function knobs(rim: Rim, perMm: number): Array<Vec2 | null> {
  return rim.map((p, e) => {
    if (p.length < 8) return null;
    // Out of the piece, and along the side.
    const pts = Array.from({ length: p.length / 2 }, (_, i): Vec2 => {
      const x = p[2 * i]! / perMm;
      const y = p[2 * i + 1]! / perMm;
      return e === 0 ? [-y, x] : e === 1 ? [x, y] : e === 2 ? [y, -x] : [-x, -y];
    });
    const line = middleOf(pts.map((q) => q[0]));
    return pts.reduce((a, b) => (Math.abs(b[0] - line) > Math.abs(a[0] - line) ? b : a));
  });
}

/** A piece's knobs can't be in this hole when two of its sides or more are the wrong way round. */
const MISFITS = 2;

export interface RimPiece {
  rim: Rim | null;
  /** Its sides ('t', 'b', 'f', 'u') as the patch lies. */
  sides?: string;
}
export interface RimSpot {
  rim: Rim | null;
  /** Its sides ('t', 'b', 'f', 'o', '?'). */
  sides?: string;
}

const middleOf = (v: number[]): number => v.sort((a, b) => a - b)[v.length >> 1]!;
const nearest = (f: RimFit[]): RimFit => f.reduce((a, b) => (b.mm < a.mm ? b : a));

/**
 * For every piece, spot and quarter turn: how much the hole's rim speaks for the piece there (score units of openSpots.ts, > 0 for,
 * < 0 against), or null where nothing is known. `likely` orders a piece's spots by what else is known, for very many of them.
 */
export function rimScores(pieces: RimPiece[], spots: RimSpot[], likely?: (piece: number, spot: number) => number): Array<Array<number[] | null>> {
  const none = () => spots.map((): number[] | null => null);
  const holes = spots.map((s) => (s.rim ? readyHole(s.rim, RIM_SCORE.cellMm) : null));
  const known = holes.map((h) => h?.known.filter(Boolean).length ?? 0);
  const sides = pieces.flatMap(({ rim }) => {
    if (!rim) return [];
    const l = rim.map((r) => (Math.hypot(r[r.length - 2]! - r[0]!, r[r.length - 1]! - r[1]!) * (1 + 1 / RIM.perSide)) / KEPT);
    return [Math.sqrt(((l[0]! + l[2]!) * (l[1]! + l[3]!)) / 4)];
  });
  if (!sides.length || !holes.some(Boolean)) return pieces.map(none);
  const side = middleOf(sides);
  // Which spots and turns are worth a look: not those where the knobs are the wrong way round.
  const most = Math.max(4, Math.floor(RIM_SCORE.pairs / pieces.length));
  const holeKnobs = spots.map((s, j) => (holes[j] ? knobs(s.rim!, RIM.unit / RIM_SCORE.cellMm) : []));
  const look = pieces.map((p, i) => {
    if (!p.rim) return [];
    const at = spots.flatMap((s, j) => {
      if (!holes[j]) return [];
      const turns = [0, 1, 2, 3].map((q) => {
        let off = 0;
        for (let e = 0; e < 4; e++) {
          const a = p.sides?.[(e - q + 4) % 4];
          const b = s.sides?.[e];
          if ((a === 't' && b === 'b') || (a === 'b' && b === 't')) off++;
        }
        return off < MISFITS;
      });
      return [{ j, turns }];
    });
    if (at.length <= most) return at;
    // Too many: the likeliest, with a quick look at where the knobs sit.
    const own = knobs(p.rim, KEPT);
    const far = (j: number, q: number): number =>
      holeKnobs[j]!.reduce((sum, h, e) => {
        const k = own[(e - q + 4) % 4];
        return sum + (h && k ? Math.min(3, Math.hypot(h[0] - k[0], h[1] - k[1])) - 1.5 : 0);
      }, 0);
    const worth = new Map(at.map(({ j, turns }) => [j, (likely?.(i, j) ?? 0) - RIM_SCORE.perKnobMm * Math.min(...turns.map((on, q) => (on ? far(j, q) : 9)))]));
    return at.sort((a, b) => worth.get(b.j)! - worth.get(a.j)!).slice(0, most);
  });
  const withGap = (gapMm: number) => {
    // The pieces as big as the cells: their photo's scale is known only roughly.
    const size = RIM_SCORE.cellMm / (side + gapMm);
    const made = new Map<number, ReadyPiece>();
    const ready = (i: number): ReadyPiece => {
      const p = made.get(i) ?? readyPiece(pieces[i]!.rim!, gapMm / size);
      made.set(i, p);
      return p;
    };
    return { size, ready };
  };
  const fitAll = ({ size, ready }: ReturnType<typeof withGap>, every = 1): Array<Array<RimFit[] | null>> =>
    look.map((at, i) => {
      const row = spots.map((): RimFit[] | null => null);
      if (i % every === 0)
        for (const { j, turns } of at)
          row[j] = turns.map((on, q) =>
            on ? rimDistance(ready(i), holes[j]!, q, size) : { mm: RIM.capMm, scale: size, at: [0, 0, 0] as [number, number, number] },
          );
      return row;
    });
  /** The best pairs by the rims alone: [piece, spot]. */
  const pairsOf = (fits: Array<Array<RimFit[] | null>>): Array<[number, number]> =>
    bestAssignment(
      fits.map((row) => row.map((f, j) => (f ? (RIM.capMm - nearest(f).mm) * known[j]! : Number.NEGATIVE_INFINITY))),
      0,
    ).flatMap((j, i): Array<[number, number]> => (j >= 0 ? [[i, j]] : []));
  const start = RIM_SCORE.gaps[RIM_SCORE.gaps.length >> 1]!;
  const every = Math.ceil(pieces.length / RIM_SCORE.gapPieces);
  let fits = fitAll(withGap(start), every);
  const pairs = pairsOf(fits);
  const total = (gapMm: number): number => {
    const { size, ready } = withGap(gapMm);
    return pairs.reduce((s, [i, j]) => {
      const f = fits[i]![j]!;
      return s + known[j]! * rimDistance(ready(i), holes[j]!, f.indexOf(nearest(f)), size).mm;
    }, 0);
  };
  const totals = RIM_SCORE.gaps.map(total);
  const gap = RIM_SCORE.gaps[totals.indexOf(Math.min(...totals))]!;
  if (gap !== start || every > 1) fits = fitAll(withGap(gap));
  const stranger = spots.map((_, j) => {
    const v = fits.flatMap((row) => (row[j] ? [nearest(row[j]!).mm] : [])).filter((mm) => mm < RIM.capMm);
    return v.length >= RIM_SCORE.enough ? middleOf(v) : (RIM_SCORE.strangerMm[known[j]! - 1] ?? 0);
  });
  return fits.map((row) =>
    row.map(
      (f, j) => f?.map(({ mm }) => Math.max(-RIM_SCORE.most, Math.min(RIM_SCORE.most, (RIM_SCORE.perMm[known[j]! - 1] ?? 0) * (stranger[j]! - mm)))) ?? null,
    ),
  );
}
