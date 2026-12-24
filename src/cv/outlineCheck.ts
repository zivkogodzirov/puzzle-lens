/**
 * Which outlines are wrong (M10 part 5): the only ones that get a "?".
 *
 * Until now every pale piece got one, for its colour alone: 637 of the 1,303 single pieces on the owner's 11 skyline photos, 574 of
 * them outlined right (judged by eye), while 47 wrong outlines (a knob, a corner or a half missing, a scratch taken in) got none, for
 * being dark enough.
 *
 * Judged at the end of a photo's scan, on the maps of the second look (surfaces.ts), with the size of a piece settled:
 *  1. The table's colour at every spot, from the smooth table around it, and how much it varies there.
 *  2. What is not plain table: another colour or brightness, or an edge. Specks, scratches and rough table (narrower than a knob's
 *     neck) don't count.
 *  3. How far that reaches out from each outline (each patch belongs to the outline nearest to it). A piece's edge, its cut side and
 *     its shadow reach about as far on all pieces of a photo; a part the outline misses reaches further.
 *  4. How much of a dark piece's outline is a guess: no edge in the photo there, and table inside it (it runs out over the table),
 *     something else than table outside it (it cuts through something), or no room for a piece inside it (it follows a scratch). Not a
 *     side where pale print meets the table without a visible edge: pieces often look so on the lamp's side, and are outlined right.
 *
 * The same maps tell whether a known piece's spot is empty now (emptySpots): a pale piece that wasn't found may just have been missed.
 */
import type { Vec2 } from '../project/types';
import { fillPolygons } from './tableModel';

/** Lengths in piece sides, areas in pieces. */
export const CHECK = {
  /** The maps are shrunk by a whole number so that a piece's side is about `work` px, and to at most `most` px (speed). */
  work: 26,
  most: 1.6e6,
  /** Not the table's colour: brightness off by this share, or the colours' balance by this much; or `noise` × what the table varies there. */
  shade: 0.035,
  tint: 0.04,
  noise: 3,
  /** An edge (colourRange, as SURF.edge). */
  edge: 25,
  /** A patch narrower than twice this is a speck, or no part of the piece. */
  neck: 0.12,
  /** How far a patch reaches: up to where less than this much of it is left. */
  rest: 0.02,
  /**
   * Further than `reach`, and by `beyond` than half of the photo's outlines: a part is missing. That limit ends at `reachMax`, so that
   * missing halves show even where most outlines are wrong; shadows up to about 7 mm long stay below it.
   */
  reach: 0.2,
  beyond: 0.05,
  reachMax: 0.4,
  /** What half of the outlines reach where there is only one, with nothing to compare it with. On 18 of the owner's 20 photos: 0.09 to 0.18. */
  alone: 0.17,
  /** What begins further out than this is not the piece's own edge; when that is as much as a whole piece, it is something else beside it. */
  own: 0.12,
  beside: 1,
  /**
   * A dark piece's outline that is a guess for this long is wrong. On the owner's 11 skyline photos right ones reach 0.28; of the 14 wrong
   * ones that don't show by their reach, 10 are at 0.77 and more.
   */
  guess: 0.5,
  /** Looked at this far inside and outside the outline. */
  beyondLine: 0.1,
  /** Followed this far out. */
  far: 1.2,
  /**
   * A known piece's spot is empty when less than this share of its outline has something else than sure table within a pixel. On the
   * owner's photos of one table: at most 0.53 where a piece had been moved away, 0.95 and up where one still lay there unseen (0.67 and
   * up on drawn tables with hardly visible edges), and under it on 95 % of the empty table.
   */
  spot: 0.6,
  /** Burnt out by a lamp (all three colours at least this): a piece looks like the table there. */
  burnt: 250,
};

/** The photo's maps at the second look's size (width × height). */
export interface FullMaps {
  width: number;
  height: number;
  /** Interleaved RGB. */
  rgb: Uint8Array;
  /** Local contrast (colourRange). */
  range: Uint8Array;
  /** 1: table for sure. */
  table: Uint8Array;
  /** 1: what the table flows to (shadows too). */
  flow: Uint8Array;
  /** 0: outside the area looked at. */
  allowed: Uint8Array;
}

/** The same shrunk k × k px to one and packed: kept until the scan has settled on the piece's size (5 MB for a 12 MP photo, not 40). */
export interface CheckMaps {
  k: number;
  w: number;
  h: number;
  /** Mean colours. */
  rgb: Uint8Array;
  /** EDGE | ANY_EDGE | TABLE | FLOW | SHUT. */
  bits: Uint8Array;
}

/** Of the k × k px: at least half with an edge, any with one, at least half table, at least half reached by the table, any outside. */
const EDGE = 1;
const ANY_EDGE = 2;
const TABLE = 4;
const FLOW = 8;
const SHUT = 16;

/** Every second row and column of the table is enough to know its colour (speed). */
const skipped = (x: number, y: number, isTable: boolean) => isTable && ((x | y) & 1) === 1;

/** `side`: a piece's side in px of the full maps, as far as known. */
export function checkMaps(m: FullMaps, side: number): CheckMaps {
  const { width: W, rgb, range, table, flow, allowed } = m;
  const k = Math.max(1, Math.round(side / CHECK.work), Math.ceil(Math.sqrt((W * m.height) / CHECK.most)));
  const w = Math.floor(W / k);
  const h = Math.floor(m.height / k);
  const out: CheckMaps = { k, w, h, rgb: new Uint8Array(3 * w * h), bits: new Uint8Array(w * h) };
  const all = k * k;
  for (let y = 0, q = 0; y < h; y++)
    for (let x = 0; x < w; x++, q++) {
      const at = y * k * W + x * k;
      let e = 0;
      let t = 0;
      let f = 0;
      let open = 0;
      for (let row = at; row < at + k * W; row += W)
        for (let p = row; p < row + k; p++) {
          if (range[p]! >= CHECK.edge) e++;
          t += table[p]!;
          f += flow[p]!;
          open += allowed[p]!;
        }
      const isTable = 2 * t >= all;
      out.bits[q] = (2 * e >= all ? EDGE : 0) | (e ? ANY_EDGE : 0) | (isTable ? TABLE : 0) | (2 * f >= all ? FLOW : 0) | (open < all ? SHUT : 0);
      if (skipped(x, y, isTable)) continue;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let row = at; row < at + k * W; row += W)
        for (let p = 3 * row; p < 3 * (row + k); p += 3) {
          r += rgb[p]!;
          g += rgb[p + 1]!;
          b += rgb[p + 2]!;
        }
      out.rgb[3 * q] = Math.round(r / all);
      out.rgb[3 * q + 1] = Math.round(g / all);
      out.rgb[3 * q + 2] = Math.round(b / all);
    }
  return out;
}

export interface OutlineMeasure {
  /** How far what is not table reaches out from the outline (piece sides). */
  reach: number;
  /** How much of it lies further out than the piece's own edge (pieces). */
  beside: number;
  /** How much of it is a guess, in all (piece sides). */
  guess: number;
}

/** Steps 1–4 for each outline (px of the full maps); `side` = a piece's side there. */
export function measureOutlines(m: CheckMaps, outlines: Vec2[][], side: number): OutlineMeasure[] {
  const { k, w, h } = m;
  const small = outlines.map((o) => shrunk(o, k));
  const s = side / k;
  const own = label(small, w, h);
  const { not, plain } = notTable(m, own, s);
  const { who, dist } = spread(own, not, w, h, s);
  // How much of each outline's patch lies in each step of distance.
  const step = 0.02;
  const steps = Math.ceil(CHECK.far / step) + 1;
  const hist = new Float64Array(outlines.length * steps);
  for (let p = 0; p < who.length; p++) if (who[p]) hist[(who[p]! - 1) * steps + Math.min(steps - 1, Math.floor(dist[p]! / (3 * s) / step))]!++;
  return small.map((o, i) => {
    let left = 0;
    let reach = 0;
    let beside = 0;
    for (let b = steps - 1; b >= 0; b--) {
      const more = left + hist[i * steps + b]! / (s * s);
      if (!reach && more >= CHECK.rest) reach = (b + (more - CHECK.rest) / (more - left)) * step;
      left = more;
      if (b === Math.round(CHECK.own / step)) beside = left;
    }
    return { reach, beside, guess: guessed(m, o, i + 1, own, plain, s) };
  });
}

export interface Outlined {
  outline: Vec2[];
  /**
   * Not of touching pieces, nor cut off by the photo's edge, nor known to be wrong (splitClumps.ts step 4): those only take their own
   * surroundings out of the question, and don't say what is usual in this photo.
   */
  single: boolean;
  /** Close to the table's colour. */
  pale: boolean;
  /** Drawn anew because the check doubted it (redrawOutline.ts): it still counts as an outline that something reaches out from. */
  redrawn?: boolean;
}

/**
 * For each outline: true = it misses a part of its piece or takes in something else ("?"); false = it is right; null = can't be told
 * (not single, or it lies on or against something else than table). `limit`: how far something may reach out from an outline here.
 */
export function judgeOutlines(m: CheckMaps, all: Outlined[], side: number): { doubt: Array<boolean | null>; limit: number } {
  const ms = measureOutlines(
    m,
    all.map((p) => p.outline),
    side,
  );
  const usual = ms
    .map((v, i) => ({ v, i }))
    .filter(({ v, i }) => all[i]!.single && v.beside < CHECK.beside)
    .map(({ v, i }) => (all[i]!.redrawn ? Infinity : v.reach))
    .sort((x, y) => x - y);
  const half = usual.length > 1 ? usual[(usual.length - 1) >> 1]! : CHECK.alone;
  const limit = Math.min(CHECK.reachMax, Math.max(CHECK.reach, half + CHECK.beyond));
  return { doubt: ms.map((v, i) => (all[i]!.single ? judged(v, all[i]!.pale, limit) : null)), limit };
}

const judged = (v: OutlineMeasure, pale: boolean, limit: number): boolean | null => {
  if (!pale && v.guess >= CHECK.guess) return true;
  return v.beside >= CHECK.beside ? null : v.reach >= limit;
};

/** The same for outline i alone, on the maps round it (speed): `outlines` with those of its neighbours. */
export function judgeOne(m: CheckMaps, outlines: Vec2[][], i: number, pale: boolean, side: number, limit: number): boolean | null {
  const box = (o: Vec2[]) => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of o) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    return [x0 / m.k, y0 / m.k, x1 / m.k, y1 / m.k] as const;
  };
  const pad = (1.5 * side) / m.k;
  const [a, b, c, d] = box(outlines[i]!);
  // (From an even row and column: every second one is without its colour, see `skipped`.)
  const x0 = Math.max(0, Math.floor(a - pad)) & ~1;
  const y0 = Math.max(0, Math.floor(b - pad)) & ~1;
  const w = Math.min(m.w, Math.ceil(c + pad)) - x0;
  const h = Math.min(m.h, Math.ceil(d + pad)) - y0;
  if (w < 3 || h < 3) return null;
  const part: CheckMaps = { k: m.k, w, h, rgb: new Uint8Array(3 * w * h), bits: new Uint8Array(w * h) };
  for (let y = 0; y < h; y++) {
    const p = (y0 + y) * m.w + x0;
    part.bits.set(m.bits.subarray(p, p + w), y * w);
    part.rgb.set(m.rgb.subarray(3 * p, 3 * (p + w)), 3 * y * w);
  }
  const near = outlines.filter((o, j) => {
    if (j === i) return true;
    const [e, f, g, l] = box(o);
    return e < x0 + w && g > x0 && f < y0 + h && l > y0;
  });
  const moved = near.map((o) => o.map(([x, y]): Vec2 => [x - x0 * m.k, y - y0 * m.k]));
  return judged(measureOutlines(part, moved, side)[near.indexOf(outlines[i]!)]!, pale, limit);
}

/** Which spots of known pieces (their outlines, px of the full maps) are empty table. Not one that is partly out of sight. */
export function emptySpots(m: CheckMaps, spots: Vec2[][]): boolean[] {
  const { w, h, rgb, bits } = m;
  const burnt = ([x, y]: Vec2) => {
    const p = 3 * ((Math.round(y) & ~1) * w + (Math.round(x) & ~1));
    return Math.min(rgb[p]!, rgb[p + 1]!, rgb[p + 2]!) >= CHECK.burnt;
  };
  return spots.map((spot) => {
    const o = shrunk(spot, m.k);
    // Before walking along it: from a tilted close-up, a piece far off on the table can be anywhere, even at infinity.
    if (!o.length || !o.every(([x, y]) => x >= 1 && y >= 1 && x <= w - 2 && y <= h - 2)) return false;
    const at = along(o);
    if (at.some(([x, y]) => bits[Math.round(y) * w + Math.round(x)]! & SHUT)) return false;
    return at.filter((p) => burnt(p) || nearby(m, p, (b) => !(b & TABLE))).length < CHECK.spot * at.length;
  });
}

export const shrunk = (o: Vec2[], k: number): Vec2[] => o.map(([x, y]) => [(x + 0.5) / k - 0.5, (y + 0.5) / k - 0.5]);

/** Points along an outline, every pixel or so. */
function along(o: Vec2[]): Vec2[] {
  const at: Vec2[] = [];
  for (let i = 0; i < o.length; i++) {
    const a = o[i]!;
    const b = o[(i + 1) % o.length]!;
    const k = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1])));
    for (let t = 0; t < k; t++) at.push([a[0] + ((b[0] - a[0]) * t) / k, a[1] + ((b[1] - a[1]) * t) / k]);
  }
  return at;
}

/** Whether a pixel at most one away from a point has these bits. */
function nearby({ w, h, bits }: CheckMaps, [x, y]: Vec2, are: (b: number) => boolean): boolean {
  for (let yy = Math.max(0, Math.round(y) - 1); yy <= Math.min(h - 1, Math.round(y) + 1); yy++)
    for (let xx = Math.max(0, Math.round(x) - 1); xx <= Math.min(w - 1, Math.round(x) + 1); xx++) if (are(bits[yy * w + xx]!)) return true;
  return false;
}

/** Step 4 for one outline; `id`: its number + 1 in `own`. */
function guessed(m: CheckMaps, o: Vec2[], id: number, own: Int32Array, plain: (x: number, y: number) => boolean, side: number): number {
  const { w, h, bits } = m;
  const at = along(o);
  const n = at.length;
  let count = 0;
  at.forEach((p, i) => {
    if (nearby(m, p, (b) => (b & ANY_EDGE) !== 0)) return;
    const a = at[(i - 2 + n) % n]!;
    const b = at[(i + 2) % n]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const k = (CHECK.beyondLine * side) / (Math.hypot(dx, dy) || 1);
    let inside = false;
    let guess = false;
    for (const s of [k, -k]) {
      const x = Math.round(p[0] - s * dy);
      const y = Math.round(p[1] + s * dx);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const q = y * w + x;
      if (own[q] === id) {
        inside = true;
        if (plain(x, y)) guess = true;
      } else if (own[q] || (!(bits[q]! & (FLOW | TABLE)) && !plain(x, y))) guess = true;
    }
    if (guess || !inside) count++;
  });
  return count / side;
}

/** The number + 1 of the outline each pixel lies in (0 = none). */
export function label(outlines: Vec2[][], w: number, h: number): Int32Array {
  const own = new Int32Array(w * h);
  const mask = new Uint8Array(w * h);
  outlines.forEach((o, i) => {
    fillPolygons(mask, w, h, [o]);
    const xs = o.map((p) => p[0]);
    const ys = o.map((p) => p[1]);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)));
    const x1 = Math.min(w - 1, Math.ceil(Math.max(...xs)));
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(h - 1, Math.ceil(Math.max(...ys))); y++)
      for (let p = y * w + x0; p <= y * w + x1; p++)
        if (mask[p]) {
          own[p] = i + 1;
          mask[p] = 0;
        }
  });
  return own;
}

/** Steps 1 and 2: what is not plain table, in no outline (1), and whether a pixel has the table's colour (in outlines too). */
function notTable(m: CheckMaps, own: Int32Array, side: number): { not: Uint8Array; plain: (x: number, y: number) => boolean } {
  const { w, h, rgb, bits } = m;
  const n = w * h;
  const table = tableColour(m, own, side);
  // Off from the table's colour there: brightness and balance.
  const shade = new Float32Array(n);
  const tint = new Float32Array(n);
  const at = [0, 0, 0];
  const compare = (x: number, y: number) => {
    const p = y * w + x;
    table(x, y, at);
    const r = rgb[3 * p]! / at[0]! - 1;
    const g = rgb[3 * p + 1]! / at[1]! - 1;
    const b = rgb[3 * p + 2]! / at[2]! - 1;
    shade[p] = Math.abs(r + 2 * g + b) / 4;
    tint[p] = Math.max(Math.abs(r - g), Math.abs(b - g), Math.abs(r - b));
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!own[p] && !(bits[p]! & SHUT) && !skipped(x, y, (bits[p]! & TABLE) !== 0)) compare(x, y);
    }
  const cell = Math.max(8, Math.round(1.2 * side));
  const gw = Math.ceil(w / cell);
  const [shadeLimit, tintLimit] = limits(m, own, shade, tint, cell);
  const off = (x: number, y: number) => {
    const p = y * w + x;
    const g = Math.floor(y / cell) * gw + Math.floor(x / cell);
    return (bits[p]! & EDGE) !== 0 || shade[p]! >= shadeLimit[g]! || tint[p]! >= tintLimit[g]!;
  };
  const not = new Uint8Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!own[p] && !(bits[p]! & (SHUT | TABLE)) && off(x, y)) not[p] = 1;
    }
  // Without what is narrower than a neck. The outlines count as full: what hangs on them stays.
  const solid = new Uint8Array(n);
  for (let p = 0; p < n; p++) solid[p] = not[p] || own[p] ? 1 : 0;
  const R = 3 * CHECK.neck * side;
  const deep = distanceIn(solid, w, h);
  for (let p = 0; p < n; p++) solid[p] = deep[p]! >= R ? 0 : 1;
  const back = distanceIn(solid, w, h);
  for (let p = 0; p < n; p++) if (back[p]! >= R) not[p] = 0;
  const plain = (x: number, y: number) => {
    // By its colour even where it is as smooth as the table: pale print without an edge towards it is.
    const known = !skipped(x, y, (bits[y * w + x]! & TABLE) !== 0);
    const u = known ? x : x & ~1;
    const v = known ? y : y & ~1;
    const p = v * w + u;
    if (bits[p]! & SHUT) return true;
    if (own[p]) compare(u, v);
    return !off(u, v);
  };
  return { not, plain };
}

/** The table's colour at a spot, from the table around it: means on a coarse grid, wider where little table is in sight. */
export function tableColour({ w, h, rgb, bits }: CheckMaps, own: Int32Array, side: number): (x: number, y: number, out: number[]) => void {
  const S = 8;
  const gw = Math.ceil(w / S);
  const gh = Math.ceil(h / S);
  const sums = [0, 1, 2, 3].map(() => new Float64Array(gw * gh));
  const [sr, sg, sb, count] = sums as [Float64Array, Float64Array, Float64Array, Float64Array];
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      const p = y * w + x;
      if (!(bits[p]! & TABLE) || own[p]) continue;
      const g = Math.floor(y / S) * gw + Math.floor(x / S);
      sr[g]! += rgb[3 * p]!;
      sg[g]! += rgb[3 * p + 1]!;
      sb[g]! += rgb[3 * p + 2]!;
      count[g]!++;
    }
  const mean = new Float32Array(3 * gw * gh).fill(200);
  const done = new Uint8Array(gw * gh);
  // A third of a piece's area of table, of which every fourth pixel is looked at.
  const enough = (0.35 * side * side) / 4;
  for (let k = Math.max(1, Math.round((0.7 * side) / S)); ; k = Math.ceil(1.6 * k)) {
    const wide = k > Math.max(gw, gh);
    const around = sums.map((a) => boxSum(a, gw, gh, k));
    let open = 0;
    for (let q = 0; q < done.length; q++) {
      if (done[q]) continue;
      const n = around[3]![q]!;
      if (n >= (wide ? 1 : enough)) {
        done[q] = 1;
        for (let c = 0; c < 3; c++) mean[3 * q + c] = Math.max(20, around[c]![q]! / n);
      } else open++;
    }
    if (!open || wide) break;
  }
  // Between the grid's points: bilinear.
  return (x, y, out) => {
    const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / S - 0.5));
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / S - 0.5));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const u = fx - x0;
    const v = fy - y0;
    const a = 3 * (y0 * gw + x0);
    const right = x0 + 1 < gw ? 3 : 0;
    const down = y0 + 1 < gh ? 3 * gw : 0;
    for (let c = 0; c < 3; c++)
      out[c] = (mean[a + c]! * (1 - u) + mean[a + right + c]! * u) * (1 - v) + (mean[a + down + c]! * (1 - u) + mean[a + down + right + c]! * u) * v;
  };
}

/** Sums over (2k + 1)² cells. */
function boxSum(a: Float64Array, w: number, h: number, k: number): Float64Array {
  const t = new Float64Array(w * h);
  const o = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < Math.min(k, w); x++) s += a[y * w + x]!;
    for (let x = 0; x < w; x++) {
      if (x + k < w) s += a[y * w + x + k]!;
      if (x - k - 1 >= 0) s -= a[y * w + x - k - 1]!;
      t[y * w + x] = s;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < Math.min(k, h); y++) s += t[y * w + x]!;
    for (let y = 0; y < h; y++) {
      if (y + k < h) s += t[(y + k) * w + x]!;
      if (y - k - 1 >= 0) s -= t[(y - k - 1) * w + x]!;
      o[y * w + x] = s;
    }
  }
  return o;
}

/** How far off the table's colour is not table, per cell: `noise` × what 60 % of the table around it stays under. */
function limits({ w, h, bits }: CheckMaps, own: Int32Array, shade: Float32Array, tint: Float32Array, cell: number): [Float32Array, Float32Array] {
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const B = 64;
  const wide = 0.002;
  const least = [CHECK.shade, CHECK.tint];
  const of = [shade, tint].map((v, i) => {
    const hist = new Uint32Array(gw * gh * B);
    for (let y = 0; y < h; y += 2)
      for (let x = 0; x < w; x += 2) {
        const p = y * w + x;
        if ((bits[p]! & (FLOW | SHUT)) === FLOW && !own[p])
          hist[(Math.floor(y / cell) * gw + Math.floor(x / cell)) * B + Math.min(B - 1, Math.floor(v[p]! / wide))]!++;
      }
    const out = new Float32Array(gw * gh);
    const sum = new Float64Array(B);
    for (let gy = 0; gy < gh; gy++)
      for (let gx = 0; gx < gw; gx++) {
        let n = 0;
        for (let r = 1; r <= 5 && n < 100; r++) {
          sum.fill(0);
          n = 0;
          for (let yy = Math.max(0, gy - r); yy <= Math.min(gh - 1, gy + r); yy++)
            for (let xx = Math.max(0, gx - r); xx <= Math.min(gw - 1, gx + r); xx++)
              for (let b = 0; b < B; b++) {
                const c = hist[(yy * gw + xx) * B + b]!;
                sum[b]! += c;
                n += c;
              }
        }
        let at = 0;
        for (let c = 0; at < B - 1 && (c += sum[at]!) < 0.6 * n; at++);
        out[gy * gw + gx] = Math.max(least[i]!, CHECK.noise * (n ? (at + 0.5) * wide : 0.05));
      }
    return out;
  });
  return [of[0]!, of[1]!];
}

/** Step 3: the outline each patch belongs to (number + 1; the nearest one through what is not table) and how far out it is (3 = 1 px). */
function spread(own: Int32Array, not: Uint8Array, w: number, h: number, side: number): { who: Int32Array; dist: Uint16Array } {
  const n = w * h;
  const most = Math.round(3 * CHECK.far * side);
  const who = new Int32Array(n);
  const dist = new Uint16Array(n).fill(65535);
  const at: number[][] = Array.from({ length: most + 1 }, () => []);
  const reach = (q: number, d: number, id: number) => {
    if (!not[q] || dist[q]! <= d || d > most) return;
    dist[q] = d;
    who[q] = id;
    at[d]!.push(q);
  };
  const next = (p: number, d: number, id: number) => {
    const x = p % w;
    const l = x > 0;
    const r = x < w - 1;
    if (l) reach(p - 1, d + 3, id);
    if (r) reach(p + 1, d + 3, id);
    if (p >= w) {
      reach(p - w, d + 3, id);
      if (l) reach(p - w - 1, d + 4, id);
      if (r) reach(p - w + 1, d + 4, id);
    }
    if (p + w < n) {
      reach(p + w, d + 3, id);
      if (l) reach(p + w - 1, d + 4, id);
      if (r) reach(p + w + 1, d + 4, id);
    }
  };
  for (let p = 0; p < n; p++) if (own[p]) next(p, 0, own[p]!);
  for (let d = 3; d <= most; d++) for (const p of at[d]!) if (dist[p] === d) next(p, d, who[p]!);
  return { who, dist };
}

/** Distance of each marked pixel to the nearest one that isn't (3 = 1 px; 4 on the diagonal). */
export function distanceIn(mask: Uint8Array, w: number, h: number): Uint16Array {
  const d = new Uint16Array(w * h);
  for (let p = 0; p < d.length; p++) d[p] = mask[p] ? 60000 : 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      let v = d[p]!;
      if (!v) continue;
      if (x > 0 && d[p - 1]! + 3 < v) v = d[p - 1]! + 3;
      if (y > 0) {
        if (d[p - w]! + 3 < v) v = d[p - w]! + 3;
        if (x > 0 && d[p - w - 1]! + 4 < v) v = d[p - w - 1]! + 4;
        if (x < w - 1 && d[p - w + 1]! + 4 < v) v = d[p - w + 1]! + 4;
      }
      d[p] = v;
    }
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      const p = y * w + x;
      let v = d[p]!;
      if (!v) continue;
      if (x < w - 1 && d[p + 1]! + 3 < v) v = d[p + 1]! + 3;
      if (y < h - 1) {
        if (d[p + w]! + 3 < v) v = d[p + w]! + 3;
        if (x < w - 1 && d[p + w + 1]! + 4 < v) v = d[p + w + 1]! + 4;
        if (x > 0 && d[p + w - 1]! + 4 < v) v = d[p + w - 1]! + 4;
      }
      d[p] = v;
    }
  return d;
}
