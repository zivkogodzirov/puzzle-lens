/**
 * A drawn photo of a finished (or nearly finished) puzzle on a table, straight from above: knobs, a dark seam between two pieces, the
 * table seen through the holes, light that falls off, and noise. For the finished-puzzle check (src/cv/assembledGrid.ts): the owner's
 * photos show one puzzle only, and none with a plain sky.
 */
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import type { Vec2 } from '../../src/project/types';

export type Rgb = [number, number, number];

export interface DrawnPuzzle {
  cols: number;
  rows: number;
  /** Pixels per piece. */
  cell: number;
  /** Missing pieces: [column, row]. */
  holes?: Array<[number, number]>;
  /** The print's colour in a cell, and how much its brightness varies there (levels, standard deviation). */
  print: (col: number, row: number) => { rgb: Rgb; grain: number };
  table?: Rgb;
  /** The light at a place of the picture (0–1 across and down): 1 = as the colours are. */
  light?: (u: number, v: number) => number;
  /** A lamp's glare on a finished puzzle at a place: levels added to all colours. */
  glare?: (u: number, v: number) => number;
  /** How dark a seam is: its share of the print's brightness. */
  seam?: number;
  seed?: number;
}

const CREAM: Rgb = [236, 232, 222];

export function drawPuzzle({ cols, rows, cell, holes = [], print, table = CREAM, light = () => 1, glare = () => 0, seam = 0.45, seed = 1 }: DrawnPuzzle): {
  img: PixelBuffer;
  corners: Vec2[];
} {
  const margin = Math.round(1.6 * cell);
  const W = cols * cell + 2 * margin;
  const H = rows * cell + 2 * margin;
  let s = seed;
  const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const noise = () => random() + random() + random() + random() - 2; // sd 0.58
  // Which way each knob points: to the right or down (1), or back (-1).
  const right = Array.from({ length: cols * rows }, () => (random() < 0.5 ? 1 : -1));
  const down = Array.from({ length: cols * rows }, () => (random() < 0.5 ? 1 : -1));
  /** Whether a knob across an edge covers a place `out` beyond the edge and `along` it from its middle (both in cells). */
  const knob = (out: number, along: number) => (out >= 0 && out < 0.1 && Math.abs(along) < 0.075) || Math.hypot(out - 0.15, along) < 0.11;
  /** The piece at a place (in cells), −1 off the puzzle. */
  const pieceAt = (x: number, y: number): number => {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return -1;
    const i = Math.floor(x);
    const j = Math.floor(y);
    const [u, v] = [x - i, y - j];
    const n = j * cols + i;
    if (i < cols - 1 && right[n] === -1 && knob(1 - u, v - 0.5)) return n + 1;
    if (i > 0 && right[n - 1] === 1 && knob(u, v - 0.5)) return n - 1;
    if (j < rows - 1 && down[n] === -1 && knob(1 - v, u - 0.5)) return n + cols;
    if (j > 0 && down[n - cols] === 1 && knob(v, u - 0.5)) return n - cols;
    return n;
  };
  const missing = new Set(holes.map(([c, r]) => r * cols + c));
  const at = new Int32Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const p = pieceAt((x + 0.5 - margin) / cell, (y + 0.5 - margin) / cell);
      at[y * W + x] = missing.has(p) ? -1 : p;
    }
  // A grain of about 3 px, as print has it: noise on a coarse net, blended.
  const gw = Math.ceil(W / 3) + 2;
  const grain = Float32Array.from({ length: gw * (Math.ceil(H / 3) + 2) }, noise);
  const data = new Uint8Array(W * H * 4);
  const half = Math.max(1, Math.round(cell / 60));
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const p = at[y * W + x]!;
      let edge = false;
      for (let d = 1; d <= half && !edge; d++) edge = (x + d < W && at[y * W + x + d] !== p) || (y + d < H && at[(y + d) * W + x] !== p);
      const look = p < 0 ? { rgb: table, grain: 0.8 } : print(p % cols, Math.floor(p / cols));
      const [a, b] = [x / 3, y / 3];
      const q = Math.floor(b) * gw + Math.floor(a);
      const [fa, fb] = [a % 1, b % 1];
      const g = (grain[q]! * (1 - fa) + grain[q + 1]! * fa) * (1 - fb) + (grain[q + gw]! * (1 - fa) + grain[q + gw + 1]! * fa) * fb;
      const k = light(x / W, y / H) * (edge ? seam : 1);
      const shine = p < 0 ? 0 : glare(x / W, y / H);
      for (let c = 0; c < 3; c++)
        data[(y * W + x) * 4 + c] = Math.max(0, Math.min(255, Math.round((look.rgb[c]! + g * look.grain * 2.6) * k + shine + 1.2 * noise())));
      data[(y * W + x) * 4 + 3] = 255;
    }
  const [x1, y1] = [margin + cols * cell, margin + rows * cell];
  return {
    img: { data, width: W, height: H, stride: W * 4 },
    corners: [
      [margin, margin],
      [x1, margin],
      [x1, y1],
      [margin, y1],
    ],
  };
}

/** A picture of many colours: one per piece, from a fixed list, never the table's. */
export const colourful = (col: number, row: number): { rgb: Rgb; grain: number } => {
  const some: Rgb[] = [
    [120, 84, 62],
    [92, 104, 128],
    [168, 132, 88],
    [70, 74, 66],
    [150, 96, 90],
    [128, 142, 150],
  ];
  return { rgb: some[(col * 5 + row * 7 + ((col * row) % 3)) % some.length]!, grain: 9 };
};
