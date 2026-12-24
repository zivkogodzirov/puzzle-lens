/**
 * What lies on a finished puzzle (M10 part 11): whether an outline found there is a loose piece, and where to look for them.
 *
 * Outlines are found all over a puzzle: in a plain sky its own pieces come out one by one as loose ones do, and elsewhere they follow its
 * print and its seams (up to 59 on the 26 repainted photos of *The Kiss*, 5 on IMG_9280, where nothing lies on the puzzle). With more than
 * 2 loose pieces on it the empty spots aren't saved, so those must not count. A loose piece
 *  1. doesn't have its corners where the puzzle's pieces meet, nor lie straight in the place of just one of them;
 *  2. has bare table along at least half of its outline, and none inside it: it lies in a hole. Or else
 *  3. it has a piece's shape (four corners that make a rectangle, with straight shoulders beside them), and hides the seams under it.
 */
import type { Vec2 } from '../project/types';
import { applyH, fitHomography } from '../geo/homography';
import type { AssembledGrid } from './assembledGrid';
import type { PixelBuffer } from './frameAnalyser';
import { DEFAULT_PITCH_MM } from './pieceFinder';
import { readShape } from './shapeRead';
import { rgbToLab } from './tableModel';

/** Lengths in cells of the puzzle's grid. */
export const ON_PUZZLE = {
  /** 1: how far its corners are from the nearest places where the puzzle's pieces meet, in the mean of the four, at least. */
  off: 0.25,
  /** …and how much of it lies in one cell, at most, when it is turned by less than this (degrees): the puzzle's own pieces, outlined only in part. */
  own: 0.75,
  straight: 15,
  /**
   * 2: this share of its outline has the table this far outside it, in a hole: the colour (ΔE) that it has in one of the so many empty cells
   * nearest to it, or its tint (a, b) and darker by up to `shade` (L), as in a shadow. In a cell beside a hole, which may be a pale piece of
   * the puzzle, only `likeBeside`.
   */
  bare: 0.5,
  beyond: 0.1,
  bareInside: 0.25,
  holes: 3,
  like: 8,
  likeBeside: 4,
  tint: 6,
  shade: 25,
  /** 3: how well the corners make a piece (readShape's fit), at least: 13 of the 16 loose pieces that lie on IMG_9244 one by one have this. */
  fit: 0.3,
  /**
   * …and the seams under it: looked at where a cell's side is straight, at either end of it: from here on, for so long, a line up to `reach`
   * beside it. The piece covers a stretch when its middle is this far `inside` the outline.
   */
  from: 0.05,
  long: 0.22,
  reach: 0.14,
  inside: 0.08,
  /** A seam shows there when the best line is darker than its two sides by this share of what half of the puzzle's seams are… */
  shows: 0.35,
  /** …which is measured on about so many of them. */
  sample: 240,
  /**
   * A loose piece hides the seams: they show on less than this share of the stretches under it. When it lies on fewer than `seams` of them, in
   * the middle of a cell, only its size tells: at least a `whole` piece (in cells). The puzzle's own pieces that come out with a wrong outline
   * lie there, and are smaller (41 on the repainted photos: 0.80 at most).
   */
  share: 0.5,
  seams: 2,
  whole: 0.82,
  /** Something may lie on a cell when they show on no more than this share of the 8 round it (in dark print many are hard to see, too). */
  hidden: 0.25,
  /**
   * Or when there is no edge on more than this share of the stretches between it and the empty cells beside it: no line, and colours on either
   * side (this far from it) that are less than `step` (ΔE) apart. A loose piece in the holes has no edge there.
   */
  open: 0.5,
  aside: [0.07, 0.17] as const,
  step: 3.5,
  /**
   * With so many of these cells, and this share of all those beside empty ones, something lies in the holes for sure. (Real loose pieces laid into
   * the holes of IMG_9280 and 9281: noticed on 22 of 24 pictures by this or an outline 'in a hole'. With nothing in the holes: 1 of 20 such
   * cells on IMG_9281, none on IMG_9280 and on 17 skies with holes.)
   */
  filled: 2,
  filledShare: 0.07,
};

type Grid = Pick<AssembledGrid, 'cornersPx' | 'cols' | 'rows' | 'gaps'>;
type Lab = [number, number, number];

export interface OnPuzzle {
  /** What an outline (photo px) is: a loose piece in the puzzle's holes, one on its print, or none. */
  loose: (outline: number[]) => 'in a hole' | 'on the print' | null;
  /** The cells where something may lie: neither the table shows there nor the seams round it. As four corners each, in photo px. */
  places: () => Vec2[][];
  /** Whether something lies in the puzzle's holes for sure, whatever outlines there are: several cells beside empty ones have no edge towards them. */
  filled: () => boolean;
}

export function onPuzzle(rgba: PixelBuffer, { cornersPx, cols, rows, gaps }: Grid): OnPuzzle {
  const frame: Vec2[] = [
    [0, 0],
    [cols, 0],
    [cols, rows],
    [0, rows],
  ];
  const toGrid = fitHomography(cornersPx as Vec2[], frame);
  const toPhoto = fitHomography(frame, cornersPx as Vec2[]);
  if (!toGrid || !toPhoto) return { loose: () => null, places: () => [], filled: () => false };
  const at = (u: number, v: number): Vec2 => applyH(toPhoto, [u, v]);
  /** The mean colour of some places on the grid. */
  const colour = (places: Vec2[]): Lab => {
    const sum = [0, 0, 0];
    for (const [u, v] of places) {
      const p = pixel(rgba, at(u, v));
      for (let c = 0; c < 3; c++) sum[c]! += rgba.data[p + c]!;
    }
    return rgbToLab(sum[0]! / places.length, sum[1]! / places.length, sum[2]! / places.length);
  };

  // The seams.
  const ends = [ON_PUZZLE.from, 1 - ON_PUZZLE.from - ON_PUZZLE.long] as const;
  /** The straight stretch at end k of the top side (0, 1) or of the left side (2, 3) of a cell. */
  const stretch = (i: number, j: number, k: number): Stretch => (k < 2 ? { u: i + ends[k]!, v: j, along: 'u' } : { u: i, v: j + ends[k - 2]!, along: 'v' });
  const depths = new Map<number, number>();
  const depth = (i: number, j: number, k: number): number => {
    const key = 4 * (j * (cols + 1) + i) + k;
    let d = depths.get(key);
    if (d === undefined) depths.set(key, (d = seamDepth(rgba, at, stretch(i, j, k))));
    return d;
  };
  let usual: number | undefined;
  /** How dark half of the puzzle's seams are. */
  const typical = (): number => {
    if (usual !== undefined) return usual;
    const all: Array<[number, number, number]> = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) for (let k = 0; k < 4; k++) if (k < 2 ? j > 0 : i > 0) all.push([i, j, k]);
    const step = Math.max(1, Math.floor(all.length / ON_PUZZLE.sample));
    const some = all.filter((_, n) => n % step === 0).map((s) => depth(...s));
    return (usual = some.sort((a, b) => a - b)[some.length >> 1] ?? 0);
  };
  const shows = (i: number, j: number, k: number) => depth(i, j, k) > ON_PUZZLE.shows * typical();

  // The holes: the empty cells, with the table's colour in each, and those that something lies on.
  const empty = new Set(gaps.map(([i, j]) => j * cols + i));
  /** Whether there is an edge at a stretch between two cells: a line, or another colour on either side. */
  const edge = (i: number, j: number, k: number): boolean => {
    if (shows(i, j, k)) return true;
    const s = stretch(i, j, k);
    const [a, b] = ON_PUZZLE.aside;
    const side = (sign: number) =>
      colour(
        Array.from({ length: 35 }, (_, n): Vec2 => {
          const along = ((n % 7) / 6) * ON_PUZZLE.long;
          const off = sign * (a + ((b - a) * Math.floor(n / 7)) / 4);
          return s.along === 'u' ? [s.u + along, s.v + off] : [s.u + off, s.v + along];
        }),
      );
    const [p, q] = [side(1), side(-1)];
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > ON_PUZZLE.step;
  };
  /** The four sides of a cell that aren't the puzzle's: the cell there, and the number of the side's first stretch. */
  const sides = (i: number, j: number) =>
    (
      [
        [i, j - 1, i, j, 0],
        [i, j + 1, i, j + 1, 0],
        [i - 1, j, i, j, 2],
        [i + 1, j, i + 1, j, 2],
      ] as const
    ).filter(([a, b]) => a >= 0 && b >= 0 && a < cols && b < rows);
  let coveredHoles: Set<number> | undefined;
  /** The cells beside an empty one that aren't empty, but show no edge towards it. */
  const covered = (): Set<number> => {
    if (coveredHoles) return coveredHoles;
    coveredHoles = new Set();
    for (const [i, j] of gaps)
      for (const [a, b] of sides(i, j)) {
        const n = b * cols + a;
        if (empty.has(n) || coveredHoles.has(n)) continue;
        const ends = sides(a, b)
          .filter(([c, d]) => empty.has(d * cols + c))
          .flatMap(([, , c, d, k]) => [edge(c, d, k), edge(c, d, k + 1)]);
        if (ends.filter(Boolean).length <= ON_PUZZLE.open * ends.length) coveredHoles.add(n);
      }
    return coveredHoles;
  };
  const holes = gaps.map(([i, j]) => ({
    i,
    j,
    lab: colour(Array.from({ length: 49 }, (_, n): Vec2 => [i + 0.35 + 0.05 * (n % 7), j + 0.35 + 0.05 * Math.floor(n / 7)])),
  }));
  /** Whether a place on the grid lies in or beside a hole and shows the table, as one of the empty cells nearest to it does. */
  const isTable = (u: number, v: number, like: number = ON_PUZZLE.like): boolean => {
    const [i, j] = [Math.floor(u), Math.floor(v)];
    const inHole = empty.has(j * cols + i) || covered().has(j * cols + i);
    if (!inHole && ![-1, 0, 1].some((dj) => [-1, 0, 1].some((di) => i + di >= 0 && i + di < cols && empty.has((j + dj) * cols + i + di)))) return false;
    const near = holes
      .map((h) => ({ ...h, far: Math.hypot(h.i + 0.5 - u, h.j + 0.5 - v) }))
      .sort((a, b) => a.far - b.far)
      .slice(0, ON_PUZZLE.holes);
    const lab = colour([
      [u, v],
      [u + 0.02, v],
      [u - 0.02, v],
      [u, v + 0.02],
      [u, v - 0.02],
    ]);
    return near.some(({ lab: t }) => {
      const tint = Math.hypot(lab[1] - t[1], lab[2] - t[2]);
      const darker = t[0] - lab[0];
      const off = Math.hypot(tint, darker);
      if (!inHole || like < ON_PUZZLE.like) return off <= ON_PUZZLE.likeBeside;
      return off <= like || (tint <= ON_PUZZLE.tint && darker > 0 && darker <= ON_PUZZLE.shade);
    });
  };
  /** The share of an outline (on the grid) that has the table just outside it. */
  const bare = (o: Vec2[]): number => {
    const turn = Math.sign(o.reduce((n, [x, y], i) => n + x * o[(i + 1) % o.length]![1] - o[(i + 1) % o.length]![0] * y, 0));
    const step = Math.max(1, Math.floor(o.length / 80));
    let n = 0;
    let table = 0;
    for (let i = 0; i < o.length; i += step) {
      const [a, b] = [o[(i - step + o.length) % o.length]!, o[(i + step) % o.length]!];
      const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
      const d = Math.hypot(dx, dy);
      if (d < 1e-6) continue;
      n++;
      if (isTable(o[i]![0] + (turn * ON_PUZZLE.beyond * dy) / d, o[i]![1] - (turn * ON_PUZZLE.beyond * dx) / d)) table++;
    }
    return n ? table / n : 0;
  };

  const loose = (outline: number[]): 'in a hole' | 'on the print' | null => {
    const o: Vec2[] = [];
    for (let i = 0; i < outline.length; i += 2) o.push(applyH(toGrid, [outline[i]!, outline[i + 1]!]));
    // In mm of a usual piece, as readShape wants it.
    const [w, h] = cellSides(cornersPx, cols, rows);
    const k = DEFAULT_PITCH_MM / Math.sqrt(w * h);
    const shape = readShape(o.flatMap(([u, v]) => [u * w * k, v * h * k]));
    if (!shape) return null;
    // 1.
    const corners = shape.corners.map(([x, y]): Vec2 => [x / (w * k), y / (h * k)]);
    if (corners.reduce((n, [u, v]) => n + Math.hypot(u - Math.round(u), v - Math.round(v)), 0) / 4 < ON_PUZZLE.off) return null;
    const turn = shape.corners.reduce((n, [x, y], i) => {
      const [x1, y1] = shape.corners[(i + 1) % 4]!;
      const deg = (Math.atan2(y1 - y, x1 - x) * 180) / Math.PI;
      return n + Math.abs(deg - 90 * Math.round(deg / 90)) / 4;
    }, 0);
    if (turn < ON_PUZZLE.straight && inOneCell(o) >= ON_PUZZLE.own) return null;
    // 2.
    if (bare(o) >= ON_PUZZLE.bare) return shareOf(o, ([u, v]) => isTable(u, v, ON_PUZZLE.likeBeside)) <= ON_PUZZLE.bareInside ? 'in a hole' : null;
    // 3.
    if (shape.fit < ON_PUZZLE.fit) return null;
    let covered = 0;
    let seen = 0;
    const us = o.map((p) => p[0]);
    const vs = o.map((p) => p[1]);
    for (let j = Math.max(0, Math.floor(Math.min(...vs))); j <= Math.min(rows - 1, Math.max(...vs)); j++)
      for (let i = Math.max(0, Math.floor(Math.min(...us))); i <= Math.min(cols - 1, Math.max(...us)); i++)
        for (let q = 0; q < 4; q++) {
          if (q < 2 ? j === 0 : i === 0) continue;
          const s = stretch(i, j, q);
          const middle: Vec2 = s.along === 'u' ? [s.u + ON_PUZZLE.long / 2, s.v] : [s.u, s.v + ON_PUZZLE.long / 2];
          if (!deepInside(o, middle, ON_PUZZLE.inside)) continue;
          covered++;
          if (shows(i, j, q)) seen++;
        }
    const hidden = covered >= ON_PUZZLE.seams ? seen < ON_PUZZLE.share * covered : areaOf(o) >= ON_PUZZLE.whole;
    return hidden ? 'on the print' : null;
  };

  const places = (): Vec2[][] => {
    const out: Vec2[][] = [];
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) {
        if (empty.has(j * cols + i)) continue;
        const ends = sides(i, j).flatMap(([, , a, b, k]) => [shows(a, b, k), shows(a, b, k + 1)]);
        if (ends.filter(Boolean).length <= ON_PUZZLE.hidden * ends.length || covered().has(j * cols + i))
          out.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
      }
    return out;
  };
  const filled = (): boolean => {
    const beside = new Set(gaps.flatMap(([i, j]) => sides(i, j).map(([a, b]) => b * cols + a)).filter((n) => !empty.has(n)));
    return covered().size >= Math.max(ON_PUZZLE.filled, ON_PUZZLE.filledShare * beside.size);
  };
  return { loose, places, filled };
}

/**
 * How many of the puzzle's lines between two pieces go on beyond each of its sides, for a piece's length: top, right, bottom, left. Where a
 * side has only some of its pieces yet, what was found can end at the next row, and those pieces stick out of it. (A loose piece lying there
 * has no seams in line with the puzzle's, or one by chance.)
 */
export function linesBeyond(rgba: PixelBuffer, { cornersPx, cols, rows }: Omit<Grid, 'gaps'>): [number, number, number, number] {
  const toPhoto = fitHomography(
    [
      [0, 0],
      [cols, 0],
      [cols, rows],
      [0, rows],
    ],
    cornersPx as Vec2[],
  );
  if (!toPhoto) return [0, 0, 0, 0];
  const at = (u: number, v: number): Vec2 => applyH(toPhoto, [u, v]);
  const depth = (along: 'u' | 'v', line: number, from: number) =>
    seamDepth(rgba, at, along === 'u' ? { u: from, v: line, along } : { u: line, v: from, along });
  const ends = [ON_PUZZLE.from, 1 - ON_PUZZLE.from - ON_PUZZLE.long];
  /** On how many of the lines a seam shows at both ends of the row that begins at `from`. */
  const count = (along: 'u' | 'v', from: number): number => {
    const across = along === 'v' ? cols : rows;
    const inner = from < 0 ? 0 : from - 1;
    const lines = Array.from({ length: across - 1 }, (_, k) => k + 1);
    const usual = lines.flatMap((k) => ends.map((e) => depth(along, k, inner + e))).sort((a, b) => a - b)[across - 1]!;
    return lines.filter((k) => ends.every((e) => depth(along, k, from + e) > ON_PUZZLE.shows * usual)).length;
  };
  return [count('v', -1), count('u', cols), count('v', rows), count('u', -1)];
}

/** Where a cell's side is straight: from (u, v) on, `long` cells along u or v. */
interface Stretch {
  u: number;
  v: number;
  along: 'u' | 'v';
}

/** The size of a cell in photo px, across and down. */
function cellSides(q: ReadonlyArray<readonly [number, number]>, cols: number, rows: number): [number, number] {
  const d = (a: number, b: number) => Math.hypot(q[a]![0] - q[b]![0], q[a]![1] - q[b]![1]);
  return [(d(0, 1) + d(3, 2)) / 2 / cols, (d(0, 3) + d(1, 2)) / 2 / rows];
}

function areaOf(o: Vec2[]): number {
  return Math.abs(o.reduce((n, [x, y], i) => n + x * o[(i + 1) % o.length]![1] - o[(i + 1) % o.length]![0] * y, 0)) / 2;
}

/** Places a tenth of a cell apart inside an outline (in cells). */
function inside(o: Vec2[]): Vec2[] {
  const us = o.map((p) => p[0]);
  const vs = o.map((p) => p[1]);
  const out: Vec2[] = [];
  for (let v = Math.min(...vs); v < Math.max(...vs); v += 0.1)
    for (let u = Math.min(...us); u < Math.max(...us); u += 0.1) if (deepInside(o, [u, v], 0)) out.push([u, v]);
  return out;
}

/** The share of the inside of an outline where `is` holds. */
function shareOf(o: Vec2[], is: (place: Vec2) => boolean): number {
  const all = inside(o);
  return all.length ? all.filter(is).length / all.length : 0;
}

/** The share of an outline (in cells) that lies in the cell with most of it. */
function inOneCell(o: Vec2[]): number {
  const per = new Map<string, number>();
  const all = inside(o);
  for (const [u, v] of all) {
    const cell = `${Math.floor(u)},${Math.floor(v)}`;
    per.set(cell, (per.get(cell) ?? 0) + 1);
  }
  return all.length ? Math.max(...per.values()) / all.length : 0;
}

/** Where a photo's pixel nearest to a point begins in its data. */
const pixel = ({ width, height, stride }: PixelBuffer, [x, y]: Vec2): number =>
  Math.max(0, Math.min(height - 1, Math.round(y))) * stride + 4 * Math.max(0, Math.min(width - 1, Math.round(x)));

/** Inside the outline, and at least `by` from it. */
function deepInside(o: Vec2[], [x, y]: Vec2, by: number): boolean {
  let inside = false;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const [ax, ay] = o[i]!;
    const [bx, by_] = o[j]!;
    if (ay > y !== by_ > y && x < ((bx - ax) * (y - ay)) / (by_ - ay) + ax) inside = !inside;
    const [ex, ey] = [bx - ax, by_ - ay];
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey || 1e-12)));
    if (Math.hypot(x - ax - t * ex, y - ay - t * ey) < by) return false;
  }
  return inside;
}

/** How much darker (8-bit luma) the best straight line along a stretch is than both its sides, in the mean of 7 places on it. */
function seamDepth(rgba: PixelBuffer, at: (u: number, v: number) => Vec2, s: Stretch): number {
  const PLACES = 7;
  const STEPS = 17;
  const SIDE = 4;
  const LEAN = 8;
  const { data } = rgba;
  const mid = STEPS + SIDE;
  const luma: Float32Array[] = [];
  for (let k = 0; k < PLACES; k++) {
    const t = (k / (PLACES - 1)) * ON_PUZZLE.long;
    const row = new Float32Array(2 * mid + 1);
    for (let j = -mid; j <= mid; j++) {
      const o = (j / STEPS) * ON_PUZZLE.reach;
      const p = pixel(rgba, s.along === 'u' ? at(s.u + t, s.v + o) : at(s.u + o, s.v + t));
      row[j + mid] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
    }
    luma.push(row);
  }
  let best = 0;
  for (let a = -STEPS; a <= STEPS; a++)
    for (let b = Math.max(-STEPS, a - LEAN); b <= Math.min(STEPS, a + LEAN); b++) {
      let sum = 0;
      for (let k = 0; k < PLACES; k++) {
        const j = mid + Math.round(a + ((b - a) * k) / (PLACES - 1));
        const row = luma[k]!;
        sum += Math.min(row[j - SIDE]!, row[j + SIDE]!) - row[j]!;
      }
      best = Math.max(best, sum / PLACES);
    }
  return best;
}
