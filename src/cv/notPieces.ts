/**
 * Outlines that are no pieces (M10 part 10): a coin, and a patch of bare table.
 *
 * A piece is cut from thick board: on a light table a dark line runs round it, its cut edge and the shadow beside it, also where its
 * print has the table's colour. A patch of table (a lamp's shine, a soft shadow) has none. A coin has one, but it is a circle, which a
 * piece's edge with its knobs and hollows never is.
 */
import { findCoin } from './coin';
import type { Cv } from './loadCv';
import { convexHull, hullArea } from './rimPieces';
import { inPoly, polygonBox, rgbToLab, type SmallRgb } from './tableModel';
import type { PieceFlags, Vec2 } from '../project/types';

type Pixels = Pick<SmallRgb, 'width' | 'height' | 'rgb'>;

/**
 * Measured on the owner's 30 photos and 18 series of them, sharp and made soft (2026-12-24): about 5,000 outlines, 4,155 of them on
 * hand-counted pieces. What isn't clearly a coin or table stays: a wrong outline can be taken off the list with a tap, a lost piece not
 * be put on it.
 */
export const NOT_PIECE = {
  /**
   * Bare table looks like what lies beside it in every way. Along its free border (with no other outline beside it: at least `free` of it)
   * half of the places differ less than `step`, and 9 of 10 have a line, dark or light, weaker than `line` and than `ofOthers` × the usual
   * one of the photo's outlines (in a soft photo, or for white pieces on a white table, all lines are weak). Its inside is as near the
   * table's tint (a, b) and brightness (L) as this, and varies by at most `spread` × as much, and 4 levels: no print.
   * Patches of table are up to 1.7 off the tint, pieces with so weak a line in soft photos 2.3 and more.
   */
  free: 0.2,
  step: 0.1,
  line: 0.07,
  ofOthers: 0.2,
  tint: 2,
  light: 3,
  spread: 1.3,
  /**
   * A coin: the convex hull of its outline is a circle (4π × area / border²: coins 0.977 and more, the owner's pieces up to 0.942), and it
   * fills it. (Pieces of other makers with four short knobs can have as round a hull, but fill at most 0.88 of it.)
   */
  round: 0.96,
  filled: 0.9,
  /**
   * A coin can also be a part of an outline: with its shadow, a line on the table or a piece that touches it (a group), and then be cut
   * like touching pieces. So it is looked for at groups, at outlines cut from others, and at those that fill their hull as nothing with
   * knobs does (`full`), up to `reach` mm wide; at most at so many `spots`, the fullest first (5 to 20 ms each). It must be so round
   * (`coin`), at most `widest` mm (the widest in use have 28 to 31), and `along` of that outline's border must run along its rim, within
   * `rim` mm: a round patch of shade or shine with pieces in it is none.
   */
  full: 0.86,
  reach: 65,
  spots: 10,
  coin: 0.92,
  widest: 33,
  along: 0.35,
  rim: 1,
  /**
   * An outline with so much of its area on a coin goes when nothing but table is left of it without the coin: less than `rest` of a piece,
   * or what looks like the table beside it (not as exactly as for a patch: the coin's shadow lies there). What is cut out of a group later
   * is a coin when half of it lies on one.
   */
  onCoin: 0.15,
  rest: 0.4,
  mostly: 0.5,
} as const;

/** The brightness across an outline's edge, at one point of it. */
export interface Across {
  x: number;
  y: number;
  /** The way out. */
  nx: number;
  ny: number;
  /** On a line of 11 px across the edge, from inside to outside. */
  line: number[];
}

/** The brightness across an outline's edge, a point every pixel (all in px of the small image). */
export function acrossEdge({ width: w, height: h, rgb }: Pixels, o: Vec2[]): Across[] {
  const light = (x: number, y: number) => {
    const q = (y * w + x) * 3;
    return (rgb[q]! + 2 * rgb[q + 1]! + rgb[q + 2]!) / 4;
  };
  /** The brightness between the pixels. */
  const at = (px: number, py: number) => {
    const x = Math.max(0, Math.min(w - 1.001, px));
    const y = Math.max(0, Math.min(h - 1.001, py));
    const u = Math.floor(x);
    const v = Math.floor(y);
    const top = light(u, v) * (u + 1 - x) + light(u + 1, v) * (x - u);
    return top * (v + 1 - y) + (light(u, v + 1) * (u + 1 - x) + light(u + 1, v + 1) * (x - u)) * (y - v);
  };
  const pts = o.flatMap(([x, y], i): Vec2[] => {
    const [u, v] = o[(i + 1) % o.length]!;
    const k = Math.max(1, Math.round(Math.hypot(u - x, v - y)));
    return Array.from({ length: k }, (_, t) => [x + ((u - x) * t) / k, y + ((v - y) * t) / k]);
  });
  const n = pts.length;
  const turn = pts.reduce((sum, [x, y], i) => sum + x * pts[(i + 1) % n]![1] - pts[(i + 1) % n]![0] * y, 0) > 0 ? 1 : -1;
  return pts.map(([x, y], i) => {
    const [ax, ay] = pts[(i - 3 + n) % n]!;
    const [bx, by] = pts[(i + 3) % n]!;
    const l = turn * (Math.hypot(bx - ax, by - ay) || 1);
    const nx = (by - ay) / l;
    const ny = (ax - bx) / l;
    return { x, y, nx, ny, line: Array.from({ length: 11 }, (_, k) => at(x + (k - 5) * nx, y + (k - 5) * ny)) };
  });
}

const ends = ({ line: l }: Across): Vec2 => [(l[0]! + l[1]!) / 2, (l[9]! + l[10]!) / 2];

/** How deep a dark line runs along the edge there: 0 = none, 1 = black, against the darker side. */
export const lineDepth = (a: Across): number => 1 - Math.min(...a.line) / Math.max(1, Math.min(...ends(a)));

export const quantile = (v: number[], q: number): number => v.sort((a, b) => a - b)[Math.floor(q * v.length)] ?? 0;

/** What an outline's free border looks like: `mask` = 1 inside all outlines. */
export function freeBorder(img: Pixels, o: Vec2[], mask: Uint8Array): { free: number; step: number; line: number } {
  const { width: w, height: h, rgb } = img;
  const all = acrossEdge(img, o);
  const step: number[] = [];
  const line: number[] = [];
  for (const a of all) {
    const at = (d: number, c: number) => {
      const x = Math.max(0, Math.min(w - 1, Math.round(a.x + d * a.nx)));
      const y = Math.max(0, Math.min(h - 1, Math.round(a.y + d * a.ny)));
      return rgb[(y * w + x) * 3 + c]!;
    };
    const [xo, yo] = [Math.round(a.x + 6 * a.nx), Math.round(a.y + 6 * a.ny)];
    if (xo < 0 || yo < 0 || xo >= w || yo >= h || mask[yo * w + xo]) continue;
    // In the colour that differs most: a piece can be as bright as the table, in another tint.
    step.push(
      Math.max(
        ...[0, 1, 2].map((c) => {
          const [i, e] = [at(-5, c) + at(-4, c), at(4, c) + at(5, c)];
          return Math.abs(i - e) / Math.max(1, i, e);
        }),
      ),
    );
    // On a dark table the cut edge is a light line.
    line.push(Math.max(lineDepth(a), Math.max(...a.line) / Math.max(1, ...ends(a)) - 1));
  }
  return { free: step.length / Math.max(1, all.length), step: quantile(step, 0.5), line: quantile(line, 0.9) };
}

/** Which of a photo's outlines are patches of bare table (small-image px). `mask`: 1 inside all of them. */
export function bareTable(img: Pixels, outlines: Vec2[][], mask: Uint8Array): boolean[] {
  const edges = outlines.map((o) => freeBorder(img, o, mask));
  const usual = quantile(
    edges.filter((e) => e.free >= NOT_PIECE.free).map((e) => e.line),
    0.5,
  );
  const weak = Math.min(NOT_PIECE.line, NOT_PIECE.ofOthers * usual);
  return edges.map((e, i) => e.free >= NOT_PIECE.free && e.step < NOT_PIECE.step && e.line < weak && looksLikeTable(img, outlines[i]!, mask));
}

/**
 * Whether the inside of an outline has the tint and the brightness of what lies beside it, and no more in it. With a coin: what is left of
 * it without that, `near` px round it left out, too.
 */
function looksLikeTable(img: Pixels, o: Vec2[], mask: Uint8Array, coin: Disc | null = null, near = 0): boolean {
  const { width: w, height: h, rgb } = img;
  const b = polygonBox(o, w, h);
  if (!b) return false;
  const inside = new Colours();
  const beside = new Colours();
  const isIn = (x: number, y: number) => x >= 0 && y >= 0 && x < b.bw && y < b.bh && b.m[y * b.bw + x] !== 0;
  const free = (x: number, y: number) => !coin || Math.hypot(x - coin.x, y - coin.y) > coin.r + near;
  // Away from the border, where the outline can be a little off.
  for (let y = 0; y < b.bh; y++)
    for (let x = 0; x < b.bw; x++)
      if (isIn(x - 4, y) && isIn(x + 4, y) && isIn(x, y - 4) && isIn(x, y + 4) && free(x + b.x0, y + b.y0)) inside.add(rgb, (y + b.y0) * w + x + b.x0);
  for (const { x, y, nx, ny } of acrossEdge(img, o))
    for (const d of [6, 7, 8]) {
      const [u, v] = [Math.round(x + d * nx), Math.round(y + d * ny)];
      if (u >= 0 && v >= 0 && u < w && v < h && !mask[v * w + u] && free(u, v)) beside.add(rgb, v * w + u);
    }
  const [p, q] = [inside.lab(), beside.lab()];
  const k = coin ? 2 : 1;
  if (Math.hypot(p[1] - q[1], p[2] - q[2]) >= k * NOT_PIECE.tint || Math.abs(p[0] - q[0]) >= k * NOT_PIECE.light) return false;
  return inside.spread() <= NOT_PIECE.spread * beside.spread() + 4 * k;
}

/** The colours of some pixels: the usual one, and how much their brightness varies (levels, without the brightest and darkest tenth). */
class Colours {
  private readonly c: [number[], number[], number[]] = [[], [], []];
  private readonly light: number[] = [];
  add(rgb: ArrayLike<number>, p: number): void {
    for (let i = 0; i < 3; i++) this.c[i]!.push(rgb[p * 3 + i]!);
    this.light.push((rgb[p * 3]! + 2 * rgb[p * 3 + 1]! + rgb[p * 3 + 2]!) / 4);
  }
  lab(): [number, number, number] {
    return rgbToLab(quantile(this.c[0], 0.5), quantile(this.c[1], 0.5), quantile(this.c[2], 0.5));
  }
  spread(): number {
    return quantile(this.light, 0.9) - quantile(this.light, 0.1);
  }
}

/** Area inside an outline (flat x, y). */
function areaOf(o: number[]): number {
  let a = 0;
  for (let i = 0; i < o.length; i += 2) {
    const j = (i + 2) % o.length;
    a += o[i]! * o[j + 1]! - o[j]! * o[i + 1]!;
  }
  return Math.abs(a / 2);
}

/** Whether an outline (flat x, y) is a coin's. */
export function isRound(o: number[]): boolean {
  const h = convexHull(o);
  const border = h.reduce((sum, [x, y], i) => sum + Math.hypot(h[(i + 1) % h.length]![0] - x, h[(i + 1) % h.length]![1] - y), 0);
  const area = areaOf(h.flat());
  return border > 0 && (4 * Math.PI * area) / border ** 2 >= NOT_PIECE.round && areaOf(o) >= NOT_PIECE.filled * area;
}

/** A coin: its middle and radius (px). */
export interface Disc {
  x: number;
  y: number;
  r: number;
}

/** Share of an outline's border that runs along a coin's rim, at most `near` from it. */
function alongRim(o: Vec2[], c: Disc, near: number): number {
  let all = 0;
  let there = 0;
  o.forEach(([x, y], i) => {
    const [u, v] = o[(i + 1) % o.length]!;
    const length = Math.hypot(u - x, v - y);
    all += length;
    if (Math.abs(Math.hypot((x + u) / 2 - c.x, (y + v) / 2 - c.y) - c.r) <= near) there += length;
  });
  return there / Math.max(1, all);
}

/** The coins at those outlines that can have one, or a part of one (NOT_PIECE.full): all in px of the small image, `ppm` px per mm. */
export function coinsAt(cv: Cv, img: Pixels, shapes: Array<{ o: Vec2[]; flags: Pick<PieceFlags, 'cut' | 'clump' | 'split'> }>, ppm: number): Disc[] {
  const coins: Disc[] = [];
  const spots = shapes
    .filter((q) => !q.flags.cut && q.o.length > 2)
    .map(({ o, flags }) => {
      const xs = o.map((v) => v[0]);
      const ys = o.map((v) => v[1]);
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const;
      return { o, flags, box, full: areaOf(o.flat()) / Math.max(1, hullArea(o.flat())) };
    })
    .filter((q) => (q.flags.split || q.flags.clump || q.full >= NOT_PIECE.full) && Math.max(q.box[2] - q.box[0], q.box[3] - q.box[1]) <= NOT_PIECE.reach * ppm)
    .sort((a, b) => b.full - a.full)
    .slice(0, NOT_PIECE.spots);
  // With a coin's width of table round it, so that most of what is looked at is table.
  const pad = 24 * ppm;
  for (const { o, box } of spots) {
    if (coins.some((c) => c.x >= box[0] && c.y >= box[1] && c.x <= box[2] && c.y <= box[3])) continue;
    const x0 = Math.max(0, Math.floor(box[0] - pad));
    const y0 = Math.max(0, Math.floor(box[1] - pad));
    const width = Math.min(img.width, Math.ceil(box[2] + pad)) - x0;
    const height = Math.min(img.height, Math.ceil(box[3] + pad)) - y0;
    const data = new Uint8Array(width * height * 4).fill(255);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) data[(y * width + x) * 4 + c] = img.rgb[((y + y0) * img.width + x + x0) * 3 + c]!;
    const found = findCoin(cv, { data, width, height, stride: width * 4 }, { pxPerMm: ppm });
    if (!found || found.circularity < NOT_PIECE.coin || found.diameterPx > NOT_PIECE.widest * ppm) continue;
    const coin = { x: found.centre[0] + x0, y: found.centre[1] + y0, r: found.diameterPx / 2 };
    if (alongRim(o, coin, NOT_PIECE.rim * ppm) >= NOT_PIECE.along) coins.push(coin);
  }
  return coins;
}

/** Share of an outline's area (flat x, y) that lies on a coin, from a net of places on it. */
export function shareOn(o: number[], { x: cx, y: cy, r }: Disc): number {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < o.length; i += 2) {
    x0 = Math.min(x0, o[i]!);
    x1 = Math.max(x1, o[i]!);
    y0 = Math.min(y0, o[i + 1]!);
    y1 = Math.max(y1, o[i + 1]!);
  }
  if (cx + r < x0 || cx - r > x1 || cy + r < y0 || cy - r > y1) return 0;
  const step = Math.max(1, Math.max(x1 - x0, y1 - y0) / 30);
  let all = 0;
  let on = 0;
  for (let y = y0 + step / 2; y < y1; y += step)
    for (let x = x0 + step / 2; x < x1; x += step) {
      if (!inPoly(o, x, y)) continue;
      all++;
      if (Math.hypot(x - cx, y - cy) <= r) on++;
    }
  return all ? on / all : 0;
}

/** Whether an outline is a coin, or has one in it and only table besides (small-image px; a piece's area is about `piecePx`). */
export function isOnCoin(img: Pixels, o: Vec2[], mask: Uint8Array, coin: Disc, ppm: number, piecePx: number): boolean {
  const share = shareOn(o.flat(), coin);
  if (share < NOT_PIECE.onCoin) return false;
  return (1 - share) * areaOf(o.flat()) < NOT_PIECE.rest * piecePx || looksLikeTable(img, o, mask, coin, NOT_PIECE.rim * ppm);
}
