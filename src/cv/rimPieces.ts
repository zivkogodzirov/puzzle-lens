/**
 * Pieces by their rims (M10 part 9): touching pieces, heaps, and pieces in a box lid or a tray.
 *
 * The colour test (pieceFinder.ts) needs one table under everything, and takes many touching pieces for one big thing. But every
 * piece has a rim of its own, a dark cut side and a light bevel, also where it touches or lies on others, and whatever it lies on:
 * brown pieces in a brown lid, too. So in the places left open the picture is cut along its rims into patches, and the patches
 * that together look like one whole piece are put together again.
 *
 * 1. Rims: the largest colour range over ± 1 px of the small detection image (at most 3 px per mm).
 * 2. Patches: flooded from the smoothest pixels on; where two floods meet is a border (a watershed). A patch hardly deeper than its
 *    border, or tiny, joins the one it meets. A piece is one patch, or a few: its body, a knob, a strip with another print.
 * 3. Patches join up, the weakest border between them first (a merge tree). Every set on the way that has a piece's size is judged
 *    (`judge`): a rim all round, four corners with sides of a piece's length, knobs of a knob's size. The best sets that don't
 *    share a patch win, and each may still take in a neighbouring patch or give one back when it looks more like a piece then.
 * 4. What is no loose piece goes (`looseOnes`): pieces built into the puzzle (three or more in line, one piece apart), the ground seen
 *    between pieces, patches of something rough (a rug), and what borders on something unknown.
 *
 * How the score was made: from the 1,307 right outlines the app had on 17 of the owner's photos and the 9,255 other sets there
 * (logistic regression, each photo judged by what the others teach: 90 % of the right ones score above all but 9 % of the wrong ones,
 * most of which are parts of the right ones and lose against them).
 */
import type { Cv } from './loadCv';
import { withScope } from './scope';
import { colourRange } from './surfaces';
import { readShape, type ShapeRead } from './shapeRead';
import type { SmallRgb } from './tableModel';
import type { Vec2 } from '../project/types';

export const RIMS = {
  /** A patch at most this much smoother than its border (8-bit colour range), or smaller than this (px), joins the one it meets. */
  depth: 6,
  small: 15,
  /** A rim is at least this strong. (The owner's table: 99 % below 9; the rims of the palest pieces: 95 % above 15.) */
  rim: 12,
  /** Size of a set (× a piece's top face), and how long and wide it may be (× a piece's side). */
  areaMin: 0.5,
  areaMax: 1.75,
  long: 2.4,
  /** A patch smaller than this (× a piece) can be a shadow on the ground, with a tint at most this far off. */
  shadeMax: 0.3,
  shadeTint: 0.15,
  /** A set without a rim along more than this (× a piece's side) is not looked at closer. */
  openMax: 1,
  /** Score from which on a set may be a piece (0–1), and how much better a change must make it. */
  score: 0.25,
  rounds: [0.9, 0.6, 0.25],
  better: 0.02,
  /** Good enough: such a one is not changed any more. (Trying all of them: the same pieces on the photos for half as much work again.) */
  good: 0.8,
  /**
   * A patch left over joins a piece when their border (at least `joinBorder` × a side long) is this much weaker than its other ones, and the
   * score falls by at most `worse`.
   */
  join: 0.75,
  /** A border inside a piece this strong (× its rim) may be another one's rim; a bit set off by one is at most `bit` pieces big. */
  cut: 0.6,
  bit: 0.35,
  joinBorder: 0.05,
  worse: 0.1,
  /** The size of a piece here is measured from at least this many clear ones (score), and used when it is this far off. */
  sizeMin: 5,
  sizeScore: 0.7,
  sizeOff: 1.08,
  /** With fewer clear ones than that, these sizes are tried too (× the piece's), where there is room for so many pieces. */
  sizeTries: [0.78, 1.28],
  sizeTry: 30,
  /** The ground: a patch of at least this many pieces that is smooth (no rim) over at least this share of it. */
  groundMin: 3,
  groundSmooth: 0.75,
  /** An island of the ground between pieces: its colour (largest relative difference between two channels, and its brightness). */
  isleTint: 0.028,
  isleShade: [0.8, 1.08] as [number, number],
  /** …with at most this share of its border on the ground itself. */
  isleGround: 0.35,
  /** …or this share of it has the table's colour. */
  tableShare: 0.6,
  /** A gap between pieces that lies in a shadow is smaller than this (× a piece). */
  gapMax: 0.2,
  /** A small patch that counts as ground beside a piece (shaded, or lit by what lies round it). */
  nearTint: 0.08,
  nearShade: [0.6, 1.4] as [number, number],
  /** The rim is this many times stronger than the print inside (pieces: 98 % above 2.18; a rug: 75 % below 2.15). */
  clear: 2.1,
  /** Its share of its convex hull is at most this: a piece has knobs or hollows, a coin has none (0.97). */
  filled: 0.94,
  /** Built in: turned alike (degrees), one piece apart (× a side) and in line. */
  turn: 9,
  apart: [0.8, 1.32] as [number, number],
  aside: 0.22,
  /** Share of its border that may be up against something unknown, and against built pieces. */
  unknown: 0.5,
  against: 0.3,
  /** It lies on the ground when this share of its border does, or it touches one that does. */
  onGround: 0.2,
  /**
   * The inside of a built puzzle is not looked at, only what lies loose against it: what is wider than twice `solid` (× a piece's side)
   * and bigger than `solidMin` pieces is built. Of the rest, what is at least `looseMin` pieces big without a fringe of `fringe` (× a side)
   * is looked at, with the built pieces up to `round` (× a side) round it: they tell which way a built piece lies.
   */
  solid: 0.75,
  solidMin: 6,
  looseMin: 0.2,
  fringe: 0.06,
  round: 1.6,
  /** Only patches this near to the ground (× a side) are looked at. */
  reach: 1.5,
  /**
   * A solid area is built when at least `heapMin` of the pieces found in it, and this share of them, lie the same way (within `turn`): 0.6
   * and more in the owner's built puzzles, 0.3 in a heap. Else it is a heap.
   */
  heapMin: 5,
  heapTurn: 0.5,
  /** A piece that lies the same way as a built area and has this share of its border against it is built in, too. */
  wall: 0.12,
  /** A side is shut in when this share of it is (RimPiece.tied, RimPiece.shut). */
  shut: 0.65,
};

/** Where to look, on (a part of) the small detection image. */
export interface RimInput {
  img: Pick<SmallRgb, 'width' | 'height' | 'rgb'>;
  /** 1: has the table's colour (the colour test), 2: that in a shadow; optional. In a lid nothing does. */
  table?: Uint8Array;
  /** A single piece's top face there (px). */
  areaAt: (x: number, y: number) => number;
  /** Millimetres per px. */
  mm: number;
  /** Outlines found before (px of the image given): how good are they? (RimResult.known) */
  known?: Vec2[][];
}

export interface RimPiece {
  /** Its pixels: 255 in a box at x0, y0. */
  roi: Uint8Array;
  x0: number;
  y0: number;
  w: number;
  h: number;
  area: number;
  /** 0–1: how much it looks like one whole piece. */
  score: number;
  /** Its outline (px of the image given). */
  outline: Vec2[];
  /** In line with a piece beside it, or with a side shut in all along by something unknown: perhaps joined to it. */
  tied: boolean;
  /** How many of its sides have hardly any ground along them. */
  shut: number;
  /** Shares of its border that lie on the ground, and against something unknown. */
  onGround: number;
  unknown: number;
}

export interface RimResult {
  pieces: RimPiece[];
  /** Pieces that are built into a puzzle there. */
  built: RimPiece[];
  /** 1: ground (also between the pieces). */
  ground: Uint8Array;
  /** How much bigger a piece is there than said (area). */
  size: number;
  /** The scores of the known outlines, as RimPiece.score. */
  known: number[];
}

/** A set of patches that may be one piece. */
interface Candidate {
  set: number[];
  area: number;
  box: [number, number, number, number];
  score: number;
  tied: boolean;
  shut: number;
  onGround: number;
  unknown: number;
  /** Outline points (flat; px), smoothed. */
  o: number[];
  /** Its corners (flat; px). */
  corners: number[];
  side: number;
  /** Mean strength of its rim, and of the edges inside. */
  rim: number;
  inside: number;
}

type Border = [length: number, strength: number, logarithm: number];

interface Patches {
  w: number;
  h: number;
  lab: Int32Array;
  n: number;
  rims: Uint8Array;
  area: Int32Array;
  /** Per patch: x0, y0, x1, y1. */
  box: Int32Array;
  /** Per patch: sums of R, G, B, mostly of its calm middle, and of their weights: a small patch is all rim but for that. */
  sum: Float64Array;
  weight: Float64Array;
  /** Pixels with a rim, per patch. */
  rough: Int32Array;
  /** Neighbours of each patch: length of the border, its summed strength, and that by its logarithm (then a weak gap in it counts more). */
  next: Array<Map<number, Border>>;
  /** Scratch: the patches of the set being judged have its number. */
  mark: { of: Int32Array; now: number };
  /** The sets judged so far: the candidate, or the most that one can score. */
  judged: Map<string, Candidate | number>;
}

/** Step 2: the patches, and which ones touch. */
export function patches(rims: Uint8Array, rgb: Uint8Array, w: number, h: number): Patches {
  const n = w * h;
  const start = new Int32Array(257);
  for (let p = 0; p < n; p++) start[rims[p]! + 1]!++;
  for (let i = 0; i < 256; i++) start[i + 1]! += start[i]!;
  const order = new Int32Array(n);
  const at = start.slice();
  for (let p = 0; p < n; p++) order[at[rims[p]!]!++] = p;
  // Union–find over the floods; `low`: the smoothest pixel of each.
  const id = new Int32Array(n);
  const parent: number[] = [0];
  const low: number[] = [0];
  const size: number[] = [0];
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const near = [0, 0, 0, 0];
  for (const p of order) {
    const x = p % w;
    const v = rims[p]!;
    let k = 0;
    let best = 0;
    for (let j = 0; j < 4; j++) {
      const q = j === 0 ? (x + 1 < w ? p + 1 : -1) : j === 1 ? (x > 0 ? p - 1 : -1) : j === 2 ? p + w : p - w;
      if (q < 0 || q >= n || !id[q]) continue;
      const r = find(id[q]!);
      let seen = false;
      for (let i = 0; i < k; i++) seen ||= near[i] === r;
      if (seen) continue;
      near[k++] = r;
      if (!best || low[r]! < low[best]!) best = r;
    }
    if (!best) {
      id[p] = parent.length;
      parent.push(parent.length);
      low.push(v);
      size.push(1);
      continue;
    }
    for (let i = 0; i < k; i++) {
      const r = near[i]!;
      if (r === best || (v - low[r]! >= RIMS.depth && size[r]! >= RIMS.small)) continue;
      parent[r] = best;
      size[best]! += size[r]!;
    }
    id[p] = best;
    size[best]!++;
  }
  const no = new Int32Array(parent.length);
  let count = 0;
  const lab = new Int32Array(n);
  for (let p = 0; p < n; p++) {
    const r = find(id[p]!);
    lab[p] = no[r]! || (no[r] = ++count);
  }
  const area = new Int32Array(count + 1);
  const rough = new Int32Array(count + 1);
  const sum = new Float64Array(3 * (count + 1));
  const weight = new Float64Array(count + 1);
  // By the strength of the edge at a pixel.
  const calm = Float64Array.from({ length: 256 }, (_, v) => 1 / (3 + v) ** 2);
  const box = new Int32Array(4 * (count + 1));
  for (let i = 0; i <= count; i++) box.set([w, h, -1, -1], 4 * i);
  const next: Patches['next'] = Array.from({ length: count + 1 }, () => new Map());
  const border = (a: number, b: number, v: number) => {
    let e = next[a]!.get(b);
    if (!e) {
      e = [0, 0, 0];
      next[a]!.set(b, e);
      next[b]!.set(a, e);
    }
    e[0]++;
    e[1] += v;
    e[2] += Math.log(v + 5);
  };
  for (let y = 0, p = 0; y < h; y++)
    for (let x = 0; x < w; x++, p++) {
      const l = lab[p]!;
      area[l]!++;
      if (rims[p]! >= RIMS.rim) rough[l]!++;
      const k = calm[rims[p]!]!;
      weight[l]! += k;
      for (let c = 0; c < 3; c++) sum[3 * l + c]! += k * rgb[3 * p + c]!;
      if (x < box[4 * l]!) box[4 * l] = x;
      if (y < box[4 * l + 1]!) box[4 * l + 1] = y;
      if (x > box[4 * l + 2]!) box[4 * l + 2] = x;
      box[4 * l + 3] = y;
      const r = x + 1 < w ? lab[p + 1]! : 0;
      if (r && r !== l) border(l, r, Math.max(rims[p]!, rims[p + 1]!));
      const d = y + 1 < h ? lab[p + w]! : 0;
      if (d && d !== l) border(l, d, Math.max(rims[p]!, rims[p + w]!));
    }
  return { w, h, lab, n: count, rims, area, box, sum, weight, rough, next, mark: { of: new Int32Array(count + 1), now: 0 }, judged: new Map() };
}

/** The outline of a mask that is one piece of area (4-connected), along the pixels' corners (flat x, y). */
export function walkRound(m: Uint8Array, w: number, h: number): number[] {
  const start = m.indexOf(1);
  if (start < 0) return [];
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && m[y * w + x] === 1;
  const sx = start % w;
  const sy = (start - sx) / w;
  let x = sx;
  let y = sy;
  // Heading: 0 right, 1 down, 2 left, 3 up, with the mask on the right.
  let d = 0;
  const o: number[] = [];
  do {
    o.push(x, y);
    x += d === 0 ? 1 : d === 2 ? -1 : 0;
    y += d === 1 ? 1 : d === 3 ? -1 : 0;
    const right = on(d === 0 || d === 3 ? x : x - 1, d === 0 || d === 1 ? y : y - 1);
    const left = on(d === 0 || d === 1 ? x : x - 1, d === 1 || d === 2 ? y : y - 1);
    if (!right) d = (d + 1) % 4;
    else if (left) d = (d + 3) % 4;
  } while ((x !== sx || y !== sy) && o.length < 8 * w * h);
  return o;
}

/** A closed outline with every point moved to the mean of the five around it. */
function smoothed(o: number[]): number[] {
  const n = o.length;
  const r = new Array<number>(n);
  for (let i = 0; i < n; i++) r[i] = (o[(i + n - 4) % n]! + o[(i + n - 2) % n]! + o[i]! + o[(i + 2) % n]! + o[(i + 4) % n]!) / 5;
  return r;
}

const over = (v: number, limit: number) => (v > limit ? v - limit : 0);

/** How much a set of patches looks like one whole piece; null when that can't be as much as `need`. */
function judge(c: Patches, set: number[], areaAt: RimInput['areaAt'], mm: number, need: number): Candidate | null {
  const key = set
    .slice()
    .sort((a, b) => a - b)
    .join();
  let q = c.judged.get(key);
  if (q === undefined || (typeof q === 'number' && q >= need)) c.judged.set(key, (q = measure(c, set, areaAt, mm, need)));
  return typeof q !== 'number' && q.score >= need ? q : null;
}

/** The same without the memory: the candidate, or the most it can score when that is less than needed. */
function measure(c: Patches, set: number[], areaAt: RimInput['areaAt'], mm: number, need: number): Candidate | number {
  let x0 = c.w;
  let y0 = c.h;
  let x1 = -1;
  let y1 = -1;
  let area = 0;
  for (const l of set) {
    area += c.area[l]!;
    x0 = Math.min(x0, c.box[4 * l]!);
    y0 = Math.min(y0, c.box[4 * l + 1]!);
    x1 = Math.max(x1, c.box[4 * l + 2]!);
    y1 = Math.max(y1, c.box[4 * l + 3]!);
  }
  const one = areaAt((x0 + x1) / 2, (y0 + y1) / 2);
  const rel = area / one;
  const side = Math.sqrt(one);
  if (rel < RIMS.areaMin || rel > RIMS.areaMax || x1 - x0 > RIMS.long * side || y1 - y0 > RIMS.long * side) return -1;
  const most = score(rel, 0, null, 0);
  if (most < need) return most;
  // Cut off by the edge of what is looked at.
  if (x0 <= 0 || y0 <= 0 || x1 >= c.w - 1 || y1 >= c.h - 1) return -1;
  const { mark, lab } = c;
  const now = ++mark.now;
  for (const l of set) mark.of[l] = now;
  const w = x1 - x0 + 3;
  const h = y1 - y0 + 3;
  const m = new Uint8Array(w * h);
  for (let y = y0; y <= y1; y++) for (let x = x0, p = y * c.w + x0, q = (y - y0 + 1) * w + 1; x <= x1; x++, p++, q++) if (mark.of[lab[p]!] === now) m[q] = 1;
  const edge = walkRound(m, w, h);
  const points = edge.length / 2;
  let open = 0;
  let rim = 0;
  for (let i = 0; i < edge.length; i += 2) {
    // The strongest of the four pixels round this corner.
    const p = (edge[i + 1]! + y0 - 1) * c.w + edge[i]! + x0 - 1;
    const v = Math.max(c.rims[p]!, c.rims[p - 1]!, c.rims[p - c.w]!, c.rims[p - c.w - 1]!);
    rim += Math.min(120, v);
    if (v < RIMS.rim) open++;
  }
  if (points < 3 * side || open > RIMS.openMax * side) return -1;
  const atMost = score(rel, open / side, null, 0);
  if (atMost < need) return atMost;
  const o = smoothed(edge);
  const shape = readShape(
    o.map((v) => v * mm),
    null,
  );
  if (!shape) return -1;
  const value = score(rel, open / side, shape, side * mm);
  if (value < need) return value;
  let inside = 0;
  let k = 0;
  const e = 3;
  for (let y = e; y < h - e; y++)
    for (let x = e; x < w - e; x++) {
      const q = y * w + x;
      if (!m[q] || !m[q - e] || !m[q + e] || !m[q - e * w] || !m[q + e * w]) continue;
      inside += Math.min(120, c.rims[(y + y0 - 1) * c.w + x + x0 - 1]!);
      k++;
    }
  return {
    set,
    area,
    box: [x0, y0, x1, y1],
    score: value,
    tied: false,
    shut: 0,
    onGround: 0,
    unknown: 0,
    o: o.map((v, i) => v + (i % 2 ? y0 : x0) - 1),
    corners: shape.corners.flatMap(([u, v]) => [u / mm + x0 - 1, v / mm + y0 - 1]),
    side,
    rim: rim / points,
    inside: k ? inside / k : 0,
  };
}

/**
 * The score (see above): how far its measures are off what right outlines have. `rel`: its size, `open`: border without a rim (× a side).
 * Without a shape: the most it can be.
 */
function score(rel: number, open: number, shape: ShapeRead | null, sideMm: number): number {
  let z = 2.98 - 3 * open - 10.5 * over(0.9, rel) - 5.9 * over(rel, 1.2);
  if (shape) {
    const long = shape.sides.map((d) => d.lengthMm / sideMm);
    const bump = Math.min(1, Math.max(...shape.sides.map((d) => Math.max(d.outMm, d.inMm) / d.lengthMm)));
    z -=
      6.7 * over(0.3, shape.fit) +
      4.3 * over(0.85, Math.min(...long)) +
      4 * over(Math.max(...long), 1.15) +
      9.6 * over(bump, 0.42) +
      23.7 * over(0.34, bump) +
      0.7 * shape.sides.filter((d) => d.kind === 'unsure').length +
      1.85 * over(0.5, shape.quality);
  }
  return 1 / (1 + Math.exp(-z));
}

/**
 * Last, every bit goes where it belongs: a group of patches in a piece, set off from the rest of it by a border as strong as a rim, moves to
 * what it has a clearly weaker border with: a neighbour (whose knob it is), the ground, or something left over. One with the ground's colour,
 * not the piece's, is ground: a gap between pieces, or the piece's own hollow with a neighbour before it.
 */
function settled(c: Patches, list: Candidate[], ground: Uint8Array, land: Ground, areaAt: RimInput['areaAt'], mm: number): Candidate[] {
  const out = list.slice();
  // Whose a patch is: 0 nobody's, n the piece n - 1, -1 the ground.
  const owner = new Int32Array(c.n + 1);
  for (let l = 1; l <= c.n; l++) if (ground[l]) owner[l] = -1;
  out.forEach((q, i) => q.set.forEach((l) => (owner[l] = i + 1)));
  /** The parts a piece falls into when its borders that are as strong as its rim are cut, without the biggest. */
  const parts = (q: Candidate): number[][] => {
    const left = new Set(q.set);
    const all: Array<{ ls: number[]; area: number }> = [];
    for (const first of q.set) {
      if (!left.delete(first)) continue;
      const ls = [first];
      let area = 0;
      for (let i = 0; i < ls.length; i++) {
        area += c.area[ls[i]!]!;
        for (const [k, [n, v]] of c.next[ls[i]!]!) if (left.has(k) && v / n < RIMS.cut * q.rim) (left.delete(k), ls.push(k));
      }
      all.push({ ls, area });
    }
    all.sort((a, b) => b.area - a.area);
    return all
      .slice(1)
      .filter((g) => g.area <= RIMS.bit * q.side * q.side)
      .map((g) => g.ls);
  };
  for (let round = 0; round < 3; round++) {
    let changed = false;
    for (let i = 0; i < out.length; i++)
      for (const g of parts(out[i]!)) {
        const q = out[i]!;
        const own = new Set(g);
        if (!g.every((l) => owner[l] === i + 1)) continue;
        // Its borders: with the rest of the piece, and with each of the others.
        const with_ = new Map<number, Border>();
        for (const l of g) for (const [k, e] of c.next[l]!) if (!own.has(k)) add(with_, owner[k]!, e);
        const here = with_.get(i + 1);
        if (!here) continue;
        let to: number | null = null;
        let least = RIMS.join * (here[1] / here[0]);
        for (const [k, [n, v]] of with_) if (k !== i + 1 && n >= RIMS.joinBorder * q.side && v / n < least) [to, least] = [k, v / n];
        if (g.every((l) => land.isLike(l)) && land.nearer(g, q.set)) to = -1;
        if (to === null) continue;
        const less = judge(
          c,
          q.set.filter((l) => !own.has(l)),
          areaAt,
          mm,
          0,
        );
        const other = to > 0 ? judge(c, [...out[to - 1]!.set, ...g], areaAt, mm, 0) : null;
        if (!less || (to > 0 && !other)) continue;
        const gain = less.score - q.score + (other ? other.score - out[to - 1]!.score : 0);
        if (gain < -RIMS.worse) continue;
        out[i] = less;
        if (other) out[to - 1] = other;
        for (const l of g) owner[l] = to;
        changed = true;
      }
    if (!changed) break;
  }
  return out;
}

/** Adds a border to the one with k. */
function add(m: Map<number, Border>, k: number, [n, v, u]: Border): void {
  const e = m.get(k);
  if (e) {
    e[0] += n;
    e[1] += v;
    e[2] += u;
  } else m.set(k, [n, v, u]);
}

/**
 * Step 3: the sets of patches that look most like pieces. `usable`: patches that may be (part of) one; `ground`: those that are ground. A
 * small patch whose weakest border is the one with the ground belongs to that, a strip of shadow beside a piece: it is ground from then on
 * (and no longer usable).
 */
function pick(c: Patches, usable: Uint8Array, ground: Uint8Array, land: Ground, areaAt: RimInput['areaAt'], mm: number): Candidate[] {
  // The clearest pieces first; then what is left joins up anew, without them in the way.
  const all: Candidate[] = [];
  for (const score of RIMS.rounds)
    for (const by of [1, 2] as const) {
      const more = joined(c, usable, ground, land, areaAt, mm, score, by);
      for (const q of more) for (const l of q.set) usable[l] = 0;
      all.push(...more);
    }
  return settled(c, all, ground, land, areaAt, mm);
}

/** One round of it: the sets with at least this score. `by`: how strong a border is, its mean strength (1) or the mean of its logarithm (2). */
function joined(
  c: Patches,
  usable: Uint8Array,
  ground: Uint8Array,
  land: Ground,
  areaAt: RimInput['areaAt'],
  mm: number,
  atLeast: number,
  by: 1 | 2,
): Candidate[] {
  const most = 2 * c.n + 2;
  const area = new Float64Array(most);
  const cx = new Float64Array(most);
  const cy = new Float64Array(most);
  const alive = new Uint8Array(most);
  const kids: Array<[number, number] | undefined> = [];
  const next: Array<Map<number, Border> | undefined> = [];
  // Borders by strength, the weakest first (a binary heap; outdated entries are skipped).
  const heap: Array<[number, number, number]> = [];
  const push = (e: [number, number, number]) => {
    let i = heap.push(e) - 1;
    while (i) {
      const p = (i - 1) >> 1;
      if (heap[p]![0] <= e[0]) break;
      heap[i] = heap[p]!;
      i = p;
    }
    heap[i] = e;
  };
  const pop = () => {
    const top = heap[0]!;
    const e = heap.pop()!;
    if (!heap.length) return top;
    let i = 0;
    for (;;) {
      let k = 2 * i + 1;
      if (k >= heap.length) break;
      if (k + 1 < heap.length && heap[k + 1]![0] < heap[k]![0]) k++;
      if (heap[k]![0] >= e[0]) break;
      heap[i] = heap[k]!;
      i = k;
    }
    heap[i] = e;
    return top;
  };
  for (let l = 1; l <= c.n; l++) {
    if (!usable[l]) continue;
    area[l] = c.area[l]!;
    cx[l] = (c.box[4 * l]! + c.box[4 * l + 2]!) / 2;
    cy[l] = (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2;
    alive[l] = 1;
    // (0 stands for the ground.)
    const m = new Map<number, Border>();
    for (const [k, e] of c.next[l]!)
      if (usable[k]) {
        m.set(k, [...e]);
        if (k > l) push([e[by] / e[0], l, k]);
      } else if (ground[k]) add(m, 0, e);
    const g = m.get(0);
    if (g) push([g[by] / g[0], l, 0]);
    next[l] = m;
  }
  const leaves = (i: number): number[] => (kids[i] ? [...leaves(kids[i]![0]), ...leaves(kids[i]![1])] : [i]);
  let last = c.n;
  while (heap.length) {
    const [v, a, b] = pop();
    if (!alive[a] || (b && !alive[b])) continue;
    const e = next[a]!.get(b)!;
    if (e[by] / e[0] !== v) continue;
    if (!b) {
      if (area[a]! >= RIMS.shadeMax * areaAt(cx[a]!, cy[a]!) || !land.isShade(leaves(a))) continue;
      alive[a] = 0;
      for (const l of leaves(a)) {
        ground[l] = 1;
        usable[l] = 0;
      }
      for (const [k, q] of next[a]!) {
        if (!k) continue;
        const there = next[k]!;
        there.delete(a);
        add(there, 0, q);
        const g = there.get(0)!;
        push([g[by] / g[0], k, 0]);
      }
      next[a] = undefined;
      continue;
    }
    const all = area[a]! + area[b]!;
    const x = (cx[a]! * area[a]! + cx[b]! * area[b]!) / all;
    const y = (cy[a]! * area[a]! + cy[b]! * area[b]!) / all;
    if (all > RIMS.areaMax * areaAt(x, y)) continue;
    const m = ++last;
    kids[m] = [a, b];
    area[m] = all;
    cx[m] = x;
    cy[m] = y;
    alive[a] = alive[b] = 0;
    alive[m] = 1;
    const both = new Map<number, Border>();
    for (const s of [a, b])
      for (const [k, q] of next[s]!) {
        if (k !== a && k !== b) add(both, k, q);
      }
    next[m] = both;
    for (const [k, q] of both) {
      if (!k) {
        push([q[by] / q[0], m, 0]);
        continue;
      }
      const there = next[k]!;
      there.delete(a);
      there.delete(b);
      there.set(m, q);
      push([q[by] / q[0], m, k]);
    }
    next[a] = next[b] = undefined;
  }
  // The best of: the whole node as one piece, or what its two halves hold.
  const best = (i: number): { sum: number; list: Candidate[] } => {
    if (area[i]! < RIMS.areaMin * areaAt(cx[i]!, cy[i]!)) return { sum: 0, list: [] };
    const [a, b] = kids[i] ? [best(kids[i]![0]), best(kids[i]![1])] : [];
    const parts = (a?.sum ?? 0) + (b?.sum ?? 0);
    const own = judge(c, leaves(i), areaAt, mm, Math.max(atLeast, parts));
    return own ? { sum: own.score, list: [own] } : { sum: parts, list: [...(a?.list ?? []), ...(b?.list ?? [])] };
  };
  const out: Candidate[] = [];
  for (let i = 1; i <= last; i++) if (alive[i]) out.push(...best(i).list);
  return gathered(c, improved(c, out, usable, areaAt, mm), usable, areaAt, mm);
}

/** Each picked set with a free patch next to it, or without one of its own, as long as it looks more like a piece then. */
function improved(c: Patches, list: Candidate[], usable: Uint8Array, areaAt: RimInput['areaAt'], mm: number): Candidate[] {
  const owned = new Uint8Array(c.n + 1);
  for (const q of list) for (const l of q.set) owned[l] = 1;
  return list.map((q) => {
    for (let round = 0; round < 6 && q.score < RIMS.good; round++) {
      const own = new Set(q.set);
      const tries: number[][] = [];
      const seen = new Set<number>();
      for (const l of q.set)
        for (const k of c.next[l]!.keys())
          if (!own.has(k) && !seen.has(k) && usable[k] && !owned[k] && c.area[k]! < 0.5 * q.side * q.side) {
            seen.add(k);
            tries.push([...q.set, k]);
          }
      if (q.set.length > 1) for (const l of q.set) if (c.area[l]! < 0.4 * q.area) tries.push(q.set.filter((k) => k !== l));
      let top = q;
      for (const t of tries) {
        const r = judge(c, t, areaAt, mm, top.score + RIMS.better);
        if (r) top = r;
      }
      if (top === q) break;
      for (const l of q.set) owned[l] = 0;
      for (const l of top.set) owned[l] = 1;
      q = top;
    }
    return q;
  });
}

/**
 * Each piece with the patches left over that are more a part of it than of what lies round them: their border with it is weaker than their
 * other borders (a corner or a knob with busy print; a strip of shadow has the piece's rim between them).
 */
function gathered(c: Patches, list: Candidate[], usable: Uint8Array, areaAt: RimInput['areaAt'], mm: number): Candidate[] {
  const owner = new Int32Array(c.n + 1);
  list.forEach((q, i) => q.set.forEach((l) => (owner[l] = i + 1)));
  const out = list.slice();
  for (let round = 0; round < 4; round++) {
    const more = new Map<number, number[]>();
    for (let l = 1; l <= c.n; l++) {
      if (owner[l] || !usable[l]) continue;
      // Its borders with each piece, and all others together.
      const own = new Map<number, [number, number]>();
      const rest = [0, 0];
      for (const [k, [n, v]] of c.next[l]!) {
        const e = owner[k] ? own.get(owner[k]!) : rest;
        if (e) {
          e[0]! += n;
          e[1]! += v;
        } else own.set(owner[k]!, [n, v]);
      }
      let best = 0;
      let least = Infinity;
      for (const [i, [n, v]] of own) if (n >= RIMS.joinBorder * out[i - 1]!.side && v / n < least) [best, least] = [i, v / n];
      if (!best) continue;
      // (Against the weakest of its other borders: with another piece, or with all else.)
      let other = rest[0]! ? rest[1]! / rest[0]! : Infinity;
      for (const [i, [n, v]] of own) if (i !== best) other = Math.min(other, v / n);
      if (least < RIMS.join * other) more.set(best, [...(more.get(best) ?? []), l]);
    }
    let changed = false;
    for (const [i, ls] of more) {
      const q = out[i - 1]!;
      // All of them, or else one by one.
      for (const add of ls.length > 1 ? [ls, ...ls.map((l) => [l])] : [ls]) {
        const now = out[i - 1]!;
        if (add.some((l) => owner[l])) continue;
        const r = judge(c, [...now.set, ...add], areaAt, mm, q.score - RIMS.worse);
        if (!r) continue;
        out[i - 1] = r;
        for (const l of add) owner[l] = i;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

/** The convex hull of an outline (flat x, y). */
export function convexHull(o: number[]): Array<[number, number]> {
  const p: Array<[number, number]> = [];
  for (let i = 0; i < o.length; i += 2) p.push([o[i]!, o[i + 1]!]);
  p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Array<[number, number]>) => {
    const h: Array<[number, number]> = [];
    for (const q of list) {
      while (h.length > 1) {
        const [a, b] = [h[h.length - 2]!, h[h.length - 1]!];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break;
        h.pop();
      }
      h.push(q);
    }
    return h.slice(0, -1);
  };
  return [...half(p), ...half(p.reverse())];
}

/** Area of the convex hull of an outline (flat x, y). */
export function hullArea(o: number[]): number {
  const h = convexHull(o);
  let a = 0;
  for (let i = 0; i < h.length; i++) {
    const [u, v] = [h[i]!, h[(i + 1) % h.length]!];
    a += u[0] * v[1] - v[0] * u[1];
  }
  return Math.abs(a / 2);
}

/** How a piece lies: its angle (radians, up to a quarter turn), its middle and its mean side. */
function pose({ corners: k }: Candidate): { turn: number; x: number; y: number; side: number } {
  let u = 0;
  let v = 0;
  let sum = 0;
  for (let i = 0; i < 8; i += 2) {
    const dx = k[(i + 2) % 8]! - k[i]!;
    const dy = k[(i + 3) % 8]! - k[i + 1]!;
    const long = Math.hypot(dx, dy);
    const t = 4 * Math.atan2(dy, dx);
    u += long * Math.cos(t);
    v += long * Math.sin(t);
    sum += long;
  }
  return { turn: Math.atan2(v, u) / 4, x: (k[0]! + k[2]! + k[4]! + k[6]!) / 4, y: (k[1]! + k[3]! + k[5]! + k[7]!) / 4, side: sum / 4 };
}

type Pose = ReturnType<typeof pose>;

/** Degrees between two angles of pieces (0–45: a quarter turn makes no difference). */
function between(a: number, b: number): number {
  const d = Math.abs((((a - b) * 180) / Math.PI) % 90);
  return Math.min(d, 90 - d);
}

/** Two pieces that lie like neighbours in a built puzzle. */
function inLine(a: Pose, b: Pose): boolean {
  if (between(a.turn, b.turn) > RIMS.turn) return false;
  const side = (a.side + b.side) / 2;
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const [c, s] = [Math.cos(a.turn), Math.sin(a.turn)];
  const p = Math.abs(dx * c + dy * s) / side;
  const q = Math.abs(dy * c - dx * s) / side;
  return Math.max(p, q) > RIMS.apart[0] && Math.max(p, q) < RIMS.apart[1] && Math.min(p, q) < RIMS.aside;
}

/** What the borders of the picked pieces meet, a little outside: ground, other picked pieces, or something unknown, perhaps a solid area (shares). */
function borders(c: Patches, list: Candidate[], owner: Int32Array, isGround: (l: number) => boolean, solid: Int32Array) {
  return list.map((q, i) => {
    const { o } = q;
    const n = o.length;
    let turn = 0;
    for (let k = 0; k < n; k += 2) turn += o[k]! * o[(k + 3) % n]! - o[(k + 2) % n]! * o[k + 1]!;
    const sign = turn > 0 ? 1 : -1;
    let ground = 0;
    let unknown = 0;
    let all = 0;
    const others = new Map<number, number>();
    const solids = new Map<number, number>();
    const hits: Array<[number, number, number]> = [];
    for (let k = 0; k < n; k += 4) {
      const dx = o[(k + 8) % n]! - o[(k + n - 8) % n]!;
      const dy = o[(k + 9) % n]! - o[(k + n - 7) % n]!;
      const long = Math.hypot(dx, dy);
      if (long < 1) continue;
      // -1: ground, -2: nothing known, -3: the piece itself (across a hollow).
      let hit = -2;
      let area = 0;
      for (const d of [0.06, 0.1, 0.15, 0.21, 0.28]) {
        const x = Math.round(o[k]! + ((sign * dy) / long) * d * q.side);
        const y = Math.round(o[k + 1]! - ((sign * dx) / long) * d * q.side);
        if (x < 0 || y < 0 || x >= c.w || y >= c.h) break;
        const l = c.lab[y * c.w + x]!;
        const j = owner[l]! - 1;
        if (j === i) {
          if (d < 0.12) continue;
          hit = -3;
        } else if (j >= 0) hit = j;
        else if (l && isGround(l)) hit = -1;
        else {
          area ||= solid[l]!;
          continue;
        }
        break;
      }
      if (hit === -3) continue;
      hits.push([o[k]!, o[k + 1]!, hit]);
      all++;
      if (hit === -1) ground++;
      else if (hit === -2) {
        unknown++;
        if (area) solids.set(area, (solids.get(area) ?? 0) + 1);
      } else others.set(hit, (others.get(hit) ?? 0) + 1);
    }
    all = Math.max(1, all);
    for (const m of [others, solids]) for (const [k, v] of m) m.set(k, v / all);
    return { ground: ground / all, unknown: unknown / all, others, solids, hits };
  });
}

/** The ground: big smooth patches. Its colour near a place, for each such patch. */
function groundOf(c: Patches, rgb: Uint8Array, areaAt: RimInput['areaAt'], table?: Uint8Array) {
  // How much of each patch has the table's colour.
  const plain = new Float64Array(c.n + 1);
  const dim = new Float64Array(c.n + 1);
  if (table)
    for (let p = 0; p < c.lab.length; p++) {
      if (table[p] === 1) plain[c.lab[p]!]!++;
      else if (table[p]) dim[c.lab[p]!]!++;
    }
  // (Pale brown print can pass for table in a shadow: only a small gap between pieces does.)
  const isTable = (l: number) => {
    const one = areaAt((c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2);
    return plain[l]! + (c.area[l]! < RIMS.gapMax * one ? dim[l]! : 0) >= RIMS.tableShare * c.area[l]!;
  };
  const is = new Uint8Array(c.n + 1);
  for (let l = 1; l <= c.n; l++) {
    const one = areaAt((c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2);
    if (c.area[l]! >= RIMS.groundMin * one && c.rough[l]! <= (1 - RIMS.groundSmooth) * c.area[l]!) is[l] = 1;
  }
  // Sums of R, G, B and the number of smooth ground pixels per 16 × 16 cell, for each ground patch in it.
  const S = 16;
  const gw = Math.ceil(c.w / S);
  const cells = new Map<number, Map<number, number[]>>();
  for (let y = 0; y < c.h; y += 2)
    for (let x = 0; x < c.w; x += 2) {
      const p = y * c.w + x;
      const l = c.lab[p]!;
      if (!is[l] || c.rims[p]! >= RIMS.rim) continue;
      const g = Math.floor(y / S) * gw + Math.floor(x / S);
      let m = cells.get(g);
      if (!m) cells.set(g, (m = new Map()));
      let t = m.get(l);
      if (!t) m.set(l, (t = [0, 0, 0, 0]));
      for (let k = 0; k < 3; k++) t[k]! += rgb[3 * p + k]!;
      t[3]!++;
    }
  // The ground's sums within `reach` cells of a cell, per patch of ground.
  const around = new Map<number, Array<{ l: number; sum: number[] }>>();
  const near = (gx: number, gy: number, reach: number): Array<{ l: number; sum: number[] }> => {
    const key = (gy * gw + gx) * 64 + reach;
    let all = around.get(key);
    if (all) return all;
    const m = new Map<number, number[]>();
    for (let v = Math.max(0, gy - reach); v <= gy + reach; v++)
      for (let u = Math.max(0, gx - reach); u <= Math.min(gw - 1, gx + reach); u++)
        for (const [l, t] of cells.get(v * gw + u) ?? []) {
          const sum = m.get(l);
          if (sum) for (let k = 0; k < 4; k++) sum[k]! += t[k]!;
          else m.set(l, t.slice());
        }
    around.set(key, (all = [...m].filter(([, t]) => t[3]! >= 12).map(([l, sum]) => ({ l, sum }))));
    return all;
  };
  /** How far a colour (sums over `n` px) is off the ground most like it within `reach` px of a point: tint and brightness; null without any ground there. */
  const off = (sum: ArrayLike<number>, at: number, n: number, x: number, y: number, reach: number): { tint: number; shade: number; l: number } | null => {
    let best: { tint: number; shade: number; l: number } | null = null;
    const far = (d: { tint: number; shade: number }) => d.tint + 0.2 * Math.abs(d.shade - 1);
    for (const { l, sum: t } of near(Math.floor(x / S), Math.floor(y / S), Math.min(63, Math.ceil(reach / S)))) {
      const part = (k: number) => (sum[at + k]! * t[3]!) / (n * Math.max(1, t[k]!));
      const [r, g, u] = [part(0), part(1), part(2)];
      const shade = (r + 2 * g + u) / 4;
      const d = { tint: Math.max(Math.abs(r - g), Math.abs(u - g), Math.abs(r - u)) / Math.max(0.01, shade), shade, l };
      if (!best || far(d) < far(best)) best = d;
    }
    return best;
  };
  // A small patch that is ground as well, perhaps in a shadow, or lit by what lies round it.
  const like = new Int8Array(c.n + 1);
  const isLike = (l: number): boolean => {
    if (is[l]) return true;
    if (!like[l]) {
      const d = off(c.sum, 3 * l, c.weight[l]!, (c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2, 80);
      // (Beside the table, the colour test knows better: a pale brown piece is not table in a shadow.)
      const same = d && d.tint < RIMS.nearTint && d.shade > RIMS.nearShade[0] && d.shade < RIMS.nearShade[1];
      like[l] = same && (!isTable(d.l) || isTable(l)) ? 1 : -1;
    }
    return like[l] === 1;
  };
  // An island of it between pieces, by its colour alone.
  const isles = Uint8Array.from({ length: c.n + 1 }, (_, l) => {
    if (!l || is[l]) return l ? 1 : 0;
    const d = off(c.sum, 3 * l, c.weight[l]!, (c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2, 80);
    return d && d.tint < RIMS.isleTint && d.shade > RIMS.isleShade[0] && d.shade < RIMS.isleShade[1] && (!isTable(d.l) || isTable(l)) ? 1 : 0;
  });
  /** The bits of a piece are more like the ground in colour than like the rest of it. */
  const nearer = (bits: number[], piece: number[]): boolean => {
    const sum = [0, 0, 0];
    const rest = [0, 0, 0];
    let n = 0;
    let m = 0;
    for (const l of piece) {
      const mine = bits.includes(l);
      if (mine) n += c.weight[l]!;
      else m += c.weight[l]!;
      for (let k = 0; k < 3; k++) (mine ? sum : rest)[k]! += c.sum[3 * l + k]!;
    }
    const l = bits[0]!;
    const d = off(sum, 0, n, (c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2, 80);
    if (!d || !m) return false;
    const [r, g, u] = [0, 1, 2].map((k) => sum[k]! / n / Math.max(1, rest[k]! / m)) as [number, number, number];
    const shade = (r + 2 * g + u) / 4;
    const tint = Math.max(Math.abs(r - g), Math.abs(u - g), Math.abs(r - u)) / Math.max(0.01, shade);
    // (Brightness counts less: a gap lies in the shadow of what is round it.)
    return d.tint + 0.2 * Math.abs(d.shade - 1) < 0.7 * (tint + 0.2 * Math.abs(shade - 1));
  };
  /** These patches may be ground in a shadow: its tint, and no brighter. */
  const isShade = (ls: number[]): boolean => {
    const sum = [0, 0, 0];
    let n = 0;
    for (const l of ls) {
      n += c.weight[l]!;
      for (let k = 0; k < 3; k++) sum[k]! += c.sum[3 * l + k]!;
    }
    const l = ls[0]!;
    const d = off(sum, 0, n, (c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2, 80);
    return !!d && d.tint < RIMS.shadeTint && d.shade < RIMS.isleShade[1];
  };
  return { is, off, isLike, isTable, isles, isShade, nearer };
}

type Ground = ReturnType<typeof groundOf>;

interface Places {
  /** Per patch, 1: a loose piece can be there. */
  open: Uint8Array;
  /** Per patch: the number of the solid area it mostly lies in (a built puzzle, or a heap), 0 = none. */
  solid: Int32Array;
}

/** Where loose pieces can be: not deep inside a solid area. */
function placesOf(cv: Cv, c: Patches, ground: Ground, one: number): Places {
  const side = Math.sqrt(one) / 2;
  // Every second pixel: 1 = something lies there.
  const w = c.w >> 1;
  const h = c.h >> 1;
  const open = new Uint8Array(c.n + 1).fill(1);
  const solidOf = new Int32Array(c.n + 1);
  // The patch at each of these pixels, and whether something lies there (1), not ground.
  const patch = new Int32Array(w * h);
  const thing = new Uint8Array(w * h);
  for (let y = 0, p = 0; y < h; y++)
    for (let x = 0; x < w; x++, p++) {
      const l = (patch[p] = c.lab[2 * y * c.w + 2 * x]!);
      if (l && !ground.isLike(l)) thing[p] = 1;
    }
  withScope((sc) => {
    const m = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const dist = sc.keep(new cv.Mat());
    /** How far each pixel is from the nearest marked one. */
    const from = (marked: (p: number) => boolean): Float32Array => {
      const v: Uint8Array = m.data;
      for (let p = 0; p < v.length; p++) v[p] = marked(p) ? 0 : 255;
      cv.distanceTransform(m, dist, cv.DIST_L2, 3);
      return dist.data32F.slice();
    };
    /** The number of the connected area of marked pixels that a pixel lies in; 0 = none that is at least `min` px big. */
    const areas = (marked: (p: number) => boolean, min: number): Int32Array => {
      const v: Uint8Array = m.data;
      for (let p = 0; p < v.length; p++) v[p] = marked(p) ? 255 : 0;
      const labels = sc.keep(new cv.Mat());
      const stats = sc.keep(new cv.Mat());
      cv.connectedComponentsWithStats(m, labels, stats, sc.keep(new cv.Mat()), 4, cv.CV_32S);
      const lab: Int32Array = labels.data32S.slice();
      const st: Int32Array = stats.data32S;
      const big = Uint8Array.from({ length: st.length / 5 }, (_, i) => (i && st[i * 5 + 4]! >= min ? 1 : 0));
      for (let p = 0; p < lab.length; p++) if (!big[lab[p]!]) lab[p] = 0;
      return lab;
    };
    const deep = from((p) => !thing[p]);
    // Far from any ground is no loose piece: the picture on a box, a dark thing.
    const least = new Float32Array(c.n + 1).fill(Infinity);
    let any = false;
    const r = RIMS.solid * side;
    for (let p = 0; p < deep.length; p++) {
      if (deep[p]! < least[patch[p]!]!) least[patch[p]!] = deep[p]!;
      any ||= deep[p]! > r;
    }
    // (Tiny ones may have none of these pixels.)
    for (let l = 1; l <= c.n; l++) open[l] = least[l]! <= RIMS.reach * side || least[l] === Infinity ? 1 : 0;
    if (!any) return;
    const inner = from((p) => deep[p]! > r);
    const solid = areas((p) => inner[p]! <= r, (RIMS.solidMin * one) / 4);
    let built = false;
    for (let p = 0; p < solid.length; p++)
      if (!thing[p]) solid[p] = 0;
      else built ||= solid[p]! > 0;
    if (!built) return;
    // Loose: not solid, and not only a fringe of it (knobs along its border).
    const edge = from((p) => !thing[p] || solid[p]! > 0);
    const loose = areas((p) => edge[p]! > RIMS.fringe * side, (RIMS.looseMin * one) / 4);
    const near = loose.some((v) => v > 0) ? from((p) => loose[p]! > 0) : null;
    const seen = new Uint8Array(c.n + 1);
    const all = new Int32Array(c.n + 1);
    const inside = new Int32Array(c.n + 1);
    for (let p = 0; p < patch.length; p++) {
      const l = patch[p]!;
      all[l]!++;
      if (near && near[p]! <= RIMS.round * side) seen[l] = 1;
      if (!solid[p]) continue;
      inside[l]!++;
      solidOf[l] = solid[p]!;
    }
    for (let l = 1; l <= c.n; l++) {
      open[l]! &= seen[l]!;
      if (inside[l]! <= all[l]! / 2) solidOf[l] = 0;
    }
  });
  return { open, solid: solidOf };
}

/** Pieces by their rims. */
export function rimPieces(cv: Cv, input: RimInput): RimResult {
  const { img, mm } = input;
  const { width: w, height: h, rgb } = img;
  const rims = colourRange(cv, img, 1, true);
  const c = patches(rims, rgb, w, h);
  // How big a piece is here, from the clear ones, when that is not what was said.
  let size = 1;
  let areaAt = input.areaAt;
  let ground = groundOf(c, rgb, areaAt, input.table);
  let places = placesOf(cv, c, ground, areaAt(w / 2, h / 2));
  let isGround = new Uint8Array(0);
  const usable = () => {
    const u = new Uint8Array(c.n + 1);
    isGround = ground.isles.slice();
    for (let l = 1; l <= c.n; l++)
      if (
        places.open[l] &&
        !isGround[l] &&
        c.area[l]! < RIMS.areaMax * areaAt((c.box[4 * l]! + c.box[4 * l + 2]!) / 2, (c.box[4 * l + 1]! + c.box[4 * l + 3]!) / 2)
      )
        u[l] = 1;
    return u;
  };
  // The clearest pieces alone tell how big one is here…
  const first = () => joined(c, usable(), isGround, ground, areaAt, mm, RIMS.sizeScore, 1);
  let clear = first();
  const at = (k: number) => {
    size = k;
    areaAt = (x, y) => size * input.areaAt(x, y);
    c.judged.clear();
    ground = groundOf(c, rgb, areaAt, input.table);
    places = placesOf(cv, c, ground, areaAt(w / 2, h / 2));
    clear = first();
  };
  // (Far off, hardly one is clear: then one that much smaller or bigger may be.)
  if (clear.length < RIMS.sizeMin && w * h >= RIMS.sizeTry * input.areaAt(w / 2, h / 2)) {
    let best = { k: 1, n: Math.max(clear.length, RIMS.sizeMin - 1) };
    for (const k of RIMS.sizeTries) {
      at(k);
      if (clear.length > best.n) best = { k, n: clear.length };
    }
    if (size !== best.k) at(best.k);
  }
  const sizes = clear.map((q) => q.area / input.areaAt((q.box[0] + q.box[2]) / 2, (q.box[1] + q.box[3]) / 2)).sort((a, b) => a - b);
  const k = sizes[sizes.length >> 1] ?? size;
  if (sizes.length >= RIMS.sizeMin && (k / size > RIMS.sizeOff || k / size < 1 / RIMS.sizeOff)) at(k);
  // …and which solid areas are heaps, their pieces not in line: these are looked at whole.
  const { heaps } = looseOnes(c, clear, ground, isGround, places.solid);
  for (let l = 1; l <= c.n; l++)
    if (heaps.has(places.solid[l]!)) {
      places.solid[l] = 0;
      places.open[l] = 1;
    }
  const list = pick(c, usable(), isGround, ground, areaAt, mm);
  const found = looseOnes(c, list, ground, isGround, places.solid);
  const { loose, built } = found;
  const seen = new Uint8Array(w * h);
  for (let p = 0; p < seen.length; p++) if (isGround[c.lab[p]!]) seen[p] = 1;
  const toPiece = (q: Candidate): RimPiece => {
    const [x0, y0, x1, y1] = q.box;
    const own = new Set(q.set);
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const roi = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (own.has(c.lab[(y + y0) * w + x + x0]!)) roi[y * bw + x] = 255;
    const outline: Vec2[] = [];
    for (let i = 0; i < q.o.length; i += 2) outline.push([q.o[i]! - 0.5, q.o[i + 1]! - 0.5]);
    return { roi, x0, y0, w: bw, h: bh, area: q.area, score: q.score, outline, tied: q.tied, shut: q.shut, onGround: q.onGround, unknown: q.unknown };
  };
  const known = (input.known ?? []).map((o) => {
    let area = 0;
    let open = 0;
    let [x, y] = [0, 0];
    let round = 0;
    o.forEach((a, i) => {
      const b = o[(i + 1) % o.length]!;
      area += (a[0] * b[1] - b[0] * a[1]) / 2;
      x += a[0] / o.length;
      y += a[1] / o.length;
      // The strongest rim within a pixel or two of each step along it.
      const long = Math.hypot(b[0] - a[0], b[1] - a[1]);
      round += long;
      for (let t = 0.5; t < long; t++) {
        const px = Math.round(a[0] + ((b[0] - a[0]) * t) / long);
        const py = Math.round(a[1] + ((b[1] - a[1]) * t) / long);
        let best = 0;
        for (let v = Math.max(0, py - 1); v <= Math.min(h - 1, py + 1); v++)
          for (let u = Math.max(0, px - 1); u <= Math.min(w - 1, px + 1); u++) best = Math.max(best, rims[v * w + u]!);
        if (best < RIMS.rim) open++;
      }
    });
    const one = areaAt(x, y);
    const side = Math.sqrt(one);
    const shape =
      round > 0
        ? readShape(
            o.flatMap(([u, v]) => [u * mm, v * mm]),
            null,
          )
        : null;
    return shape ? score(Math.abs(area) / one, open / side, shape, side * mm) : 0;
  });
  return { pieces: loose.map(toPiece), built: built.map(toPiece), ground: seen, size, known };
}

/** Step 4: the picked sets that are loose pieces, and those built into a puzzle. */
function looseOnes(
  c: Patches,
  list: Candidate[],
  ground: Ground,
  /** Per patch, 1: ground. What turns out to be is added. */
  isGround: Uint8Array,
  solid: Int32Array,
): { loose: Candidate[]; built: Candidate[]; heaps: Set<number> } {
  const owner = new Int32Array(c.n + 1);
  list.forEach((q, i) => {
    for (const l of q.set) owner[l] = i + 1;
  });
  const groundLike = (l: number) => isGround[l] === 1 || ground.isLike(l);
  let beside = borders(c, list, owner, groundLike, solid);
  // An island of the ground has its colour, and pieces all round. (A pale piece has the ground beside it.)
  const isle = list.map((q, i) => {
    if (beside[i]!.ground > RIMS.isleGround) return false;
    const sum = [0, 0, 0];
    for (const l of q.set) for (let k = 0; k < 3; k++) sum[k]! += c.sum[3 * l + k]!;
    const d = ground.off(
      sum,
      0,
      q.set.reduce((n, l) => n + c.weight[l]!, 0),
      (q.box[0] + q.box[2]) / 2,
      (q.box[1] + q.box[3]) / 2,
      2.7 * q.side,
    );
    return (
      (!!d && d.tint < RIMS.isleTint && d.shade > RIMS.isleShade[0] && d.shade < RIMS.isleShade[1]) ||
      q.set.reduce((n, l) => n + (ground.isTable(l) ? c.area[l]! : 0), 0) > RIMS.tableShare * q.area
    );
  });
  if (isle.includes(true)) {
    list.forEach((q, i) => {
      if (isle[i]) for (const l of q.set) [owner[l], isGround[l]] = [0, 1];
    });
    beside = borders(c, list, owner, groundLike, solid);
  }
  const poses = list.map(pose);
  const clear = list.map((q, i) => !isle[i] && q.rim >= RIMS.clear * (q.inside + 3));
  // The solid area each lies in. The pieces of a built puzzle all lie the same way (or a quarter turn round); in a heap they don't.
  const area = list.map((q) => {
    const votes = new Map<number, number>();
    for (const l of q.set) if (solid[l]) votes.set(solid[l]!, (votes.get(solid[l]!) ?? 0) + c.area[l]!);
    for (const [k, v] of votes) if (v > q.area / 2) return k;
    return 0;
  });
  const heaps = new Set<number>();
  const way = new Map<number, number>();
  for (const k of new Set(area)) {
    if (!k) continue;
    const there = poses.filter((_, i) => area[i] === k && clear[i]);
    // The way most of them lie.
    let best = there[0];
    let most = 0;
    for (const a of there) {
      const same = there.filter((q) => between(a.turn, q.turn) <= RIMS.turn).length;
      if (same > most) [best, most] = [a, same];
    }
    if (!best || most < Math.max(RIMS.heapMin, RIMS.heapTurn * there.length)) heaps.add(k);
    else way.set(k, best.turn);
  }
  // Three or more in line are built together.
  const parent = list.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  list.forEach((_, i) => {
    for (const [k, v] of beside[i]!.others) if (v > 0.06 && inLine(poses[i]!, poses[k]!)) parent[find(i)] = find(k);
  });
  const together = new Map<number, number>();
  list.forEach((_, i) => together.set(find(i), (together.get(find(i)) ?? 0) + 1));
  const isBuilt = list.map((_, i) => !isle[i] && (together.get(find(i))! >= 3 || (area[i]! > 0 && !heaps.has(area[i]!))));
  // …and so is what lies the same way right against a built area, or in line with a piece of one.
  for (let more = true; more;) {
    more = false;
    list.forEach((_, i) => {
      if (isBuilt[i] || isle[i]) return;
      const b = beside[i]!;
      const wall = [...b.solids].some(([k, v]) => v >= RIMS.wall && way.has(k) && between(poses[i]!.turn, way.get(k)!) <= RIMS.turn);
      if (wall || [...b.others].some(([k, v]) => isBuilt[k] && v >= RIMS.wall && inLine(poses[i]!, poses[k]!))) more = isBuilt[i] = true;
    });
  }
  const ok = list.map((q, i) => {
    if (isBuilt[i] || !clear[i] || beside[i]!.unknown > RIMS.unknown || q.area > RIMS.filled * hullArea(q.o)) return false;
    let against = 0;
    for (const [k, v] of beside[i]!.others) if (isBuilt[k]) against += v;
    return against <= RIMS.against;
  });
  list.forEach((q, i) => {
    const { corners: k } = q;
    const { x: mx, y: my } = poses[i]!;
    const all = [0, 0, 0, 0];
    const shut = [0, 0, 0, 0];
    const free = [0, 0, 0, 0];
    for (const [x, y, hit] of beside[i]!.hits) {
      // The side it belongs to: between the directions to two corners.
      for (let s = 0; s < 4; s++) {
        const [ax, ay] = [k[2 * s]! - mx, k[2 * s + 1]! - my];
        const [bx, by] = [k[(2 * s + 2) % 8]! - mx, k[(2 * s + 3) % 8]! - my];
        const way = Math.sign(ax * by - ay * bx);
        if ((ax * (y - my) - ay * (x - mx)) * way < 0 || ((x - mx) * by - (y - my) * bx) * way < 0) continue;
        all[s]!++;
        if (hit === -1) free[s]!++;
        if (hit === -2 || (hit >= 0 && (isBuilt[hit] || inLine(poses[i]!, poses[hit]!)))) shut[s]!++;
        break;
      }
    }
    const row = [...beside[i]!.others].some(([k, v]) => v > 0.06 && inLine(poses[i]!, poses[k]!));
    q.onGround = beside[i]!.ground;
    q.unknown = beside[i]!.unknown;
    q.shut = all.filter((v, s) => v > 4 && free[s]! <= (1 - RIMS.shut) * v).length;
    q.tied = row || all.some((v, s) => v > 4 && shut[s]! >= RIMS.shut * v);
  });
  // On the ground, or touching one that is.
  const on = new Uint8Array(list.length);
  const todo: number[] = [];
  list.forEach((_, i) => {
    if (ok[i] && beside[i]!.ground >= RIMS.onGround) {
      on[i] = 1;
      todo.push(i);
    }
  });
  for (let i = todo.pop(); i !== undefined; i = todo.pop())
    for (const k of beside[i]!.others.keys())
      if (ok[k] && !on[k]) {
        on[k] = 1;
        todo.push(k);
      }
  for (let l = 1; l <= c.n; l++) if (!owner[l] && groundLike(l)) isGround[l] = 1;
  return { loose: list.filter((_, i) => on[i]), built: list.filter((_, i) => isBuilt[i]), heaps };
}
