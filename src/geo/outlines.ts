/** Outlines on the table (flat x, y in mm): how big they are, how much two of them overlap, and what a spot where pieces touch still holds. */

/** Area of a polygon (flat x, y). */
export function polyArea(o: number[]): number {
  let a = 0;
  const n = o.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += o[2 * i]! * o[2 * j + 1]! - o[2 * j]! * o[2 * i + 1]!;
  }
  return Math.abs(a / 2);
}

export function inPoly(o: number[], x: number, y: number): boolean {
  let c = false;
  const n = o.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = o[2 * i]!;
    const yi = o[2 * i + 1]!;
    const xj = o[2 * j]!;
    const yj = o[2 * j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function bounds(o: number[]): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < o.length; i += 2) {
    x0 = Math.min(x0, o[i]!);
    x1 = Math.max(x1, o[i]!);
    y0 = Math.min(y0, o[i + 1]!);
    y1 = Math.max(y1, o[i + 1]!);
  }
  return [x0, y0, x1, y1];
}

/** Where the line at height y crosses an outline, from left to right: it runs inside from the 1st to the 2nd, the 3rd to the 4th… */
function crossings(o: number[], y: number): number[] {
  const at: number[] = [];
  const n = o.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const yi = o[2 * i + 1]!;
    const yj = o[2 * j + 1]!;
    if (yi > y === yj > y) continue;
    at.push(((o[2 * j]! - o[2 * i]!) * (y - yi)) / (yj - yi) + o[2 * i]!);
  }
  return at.sort((p, q) => p - q);
}

/**
 * Outlines are counted on a grid of at most so many lines each way: from a very steep photo, something far behind the table can come out
 * metres or kilometres wide.
 */
const MAX_LINES = 2000;

/**
 * How much two outlines (absolute mm, flat) overlap: the shared area ÷ the smaller outline's area
 * (0–1), counted on a 0.5 mm grid.
 */
export function outlineOverlap(a: number[], b: number[]): number {
  if (a.length < 6 || b.length < 6) return 0;
  const [ax0, ay0, ax1, ay1] = bounds(a);
  const [bx0, by0, bx1, by1] = bounds(b);
  const x0 = Math.max(ax0, bx0);
  const y0 = Math.max(ay0, by0);
  const x1 = Math.min(ax1, bx1);
  const y1 = Math.min(ay1, by1);
  if (x1 <= x0 || y1 <= y0) return 0;
  const step = Math.max(0.5, (x1 - x0) / MAX_LINES, (y1 - y0) / MAX_LINES);
  let both = 0;
  for (let y = y0 + step / 2; y < y1; y += step) {
    const inA = crossings(a, y);
    const inB = crossings(b, y);
    for (let x = x0 + step / 2, i = 0, j = 0; x < x1; x += step) {
      while (i < inA.length && inA[i]! <= x) i++;
      while (j < inB.length && inB[j]! <= x) j++;
      if (i % 2 && j % 2) both++;
    }
  }
  const smaller = Math.min(polyArea(a), polyArea(b));
  return smaller > 0 ? Math.min(1, (both * step * step) / smaller) : 0;
}

/** How much room an outline (absolute mm) has besides the others in it (mm²): where a free square of `wide` mm fits. */
function roomLeft(o: number[], others: number[][], wide: number): number {
  const [x0, y0, x1, y1] = bounds(o);
  const cell = Math.max(1, (x1 - x0) / MAX_LINES, (y1 - y0) / MAX_LINES);
  const w = Math.ceil((x1 - x0) / cell);
  const h = Math.ceil((y1 - y0) / cell);
  const need = Math.max(1, Math.round(wide / cell));
  // Cells of 1 mm (and an empty one all round): 1 where it is free, then the side of the biggest free square that ends there.
  const row = w + 2;
  const side = new Uint16Array(row * (h + 2));
  for (let j = 0; j < h; j++) {
    const line = side.subarray((j + 1) * row + 1, (j + 2) * row - 1);
    const mark = (q: number[], v: number) => {
      const at = crossings(q, y0 + (j + 0.5) * cell).map((x) => Math.max(0, Math.ceil((x - x0) / cell - 0.5)));
      for (let k = 0; k + 1 < at.length; k += 2) line.fill(v, at[k], at[k + 1]);
    };
    mark(o, 1);
    for (const q of others) mark(q, 0);
  }
  for (let at = row; at < side.length; at++) if (side[at]) side[at] = 1 + Math.min(side[at - 1]!, side[at - row]!, side[at - row - 1]!);
  // From the other end: the cells that lie in a square as wide as needed, by how much further it reaches.
  let room = 0;
  for (let at = side.length - row - 1; at > row; at--) {
    side[at] = side[at]! >= need ? need : Math.max(1, side[at + 1]!, side[at + row]!, side[at + row + 1]!) - 1;
    if (side[at]) room++;
  }
  return room * cell * cell;
}

/**
 * A spot where pieces touch holds more than the known single pieces in it when their outlines leave room for another one, and so much of a
 * piece is left of its area without theirs (which stays the same when they were moved a little). Room is only what is `wide` across both
 * ways (× a piece's side): not the rim of a loose outline, nor the gaps between the known pieces, which add up in a big spot. A piece fills
 * `filled` of its area that way, the rest are its knobs and corners. In the spots with known pieces of the photo pairs (by eye): at most
 * 0.14 of a piece's room where they were all there is (0.64 with one moved, but then 0.03 of a piece's area), and from 0.64 and 0.59 where
 * there was one more.
 */
export const GROUP_REST = { wide: 0.25, room: 0.4, area: 0.5, filled: 0.85 };

/**
 * How many pieces lie in a spot where pieces touch (its outline, about `n` pieces big) besides the known ones in it (their outlines there,
 * and how much of the spot each takes). `one`: a piece's area.
 */
export function restIn(spot: number[], n: number, known: Array<{ outline: number[]; area: number }>, one: number): number {
  if (!known.length) return n;
  const room = roomLeft(
    spot,
    known.map((k) => k.outline),
    GROUP_REST.wide * Math.sqrt(one),
  );
  const area = polyArea(spot) - known.reduce((sum, k) => sum + k.area, 0);
  if (room < GROUP_REST.room * one || area < GROUP_REST.area * one) return 0;
  return Math.max(1, Math.min(n - known.length, Math.round(room / (GROUP_REST.filled * one))));
}
