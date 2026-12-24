/**
 * The finished puzzle found by its net of seams, whatever its colours (M10 part 11: src/cv/puzzleNet.ts, alignToSeams in
 * src/cv/assembledGrid.ts), on drawn puzzles: a big pale sky in the table's own colour, other tables, a photo taken askew, loose pieces and
 * a box against the puzzle, and photos in which there is no finished puzzle. (The owner's photos: cv-real-nearly-finished.test.ts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { alignToSeams } from '../../src/cv/assembledGrid';
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import { fourSides, puzzleByNet } from '../../src/cv/puzzleNet';
import { finishedPuzzle } from '../../src/cv/scanFreePixels';
import type { Vec2 } from '../../src/project/types';
import { getCv, type Cv } from '../helpers/cv';
import { colourful, drawPuzzle, lay, seenFrom, type DrawnPuzzle, type PuzzlePhoto, type Rgb } from '../helpers/drawnPuzzle';
import { cutPiece, drawTable, rect, type Thing } from '../helpers/drawnTable';
import { cropBuffer } from '../helpers/images';

type Cell = [number, number];
const SIZE = { cols: 12, rows: 13, cell: 62, margin: 2.6 };
const COUNT = SIZE.cols * SIZE.rows;
const GRID = { cols: SIZE.cols, rows: SIZE.rows };
/** The upper half is sky. */
const under =
  (rgb: Rgb, grain = 1.5): DrawnPuzzle['print'] =>
  (col, row) =>
    row < 7 ? { rgb, grain } : colourful(col, row);
const draw = (d: Partial<DrawnPuzzle>) => drawPuzzle({ ...SIZE, print: under([229, 224, 219]), ...d });
/** One at the edge, a corner, a pair and one alone. */
const HOLES: Cell[] = [
  [0, 9],
  [11, 12],
  [5, 9],
  [6, 9],
  [8, 11],
];

let cv: Cv;
beforeAll(async () => {
  cv = await getCv();
});

/** How far the corners found are from the true ones, in pieces: the furthest of the four. */
function off(found: ReadonlyArray<readonly [number, number]> | null, { corners }: Pick<PuzzlePhoto, 'corners'>): number {
  expect(found).not.toBeNull();
  const near = corners.map(([x, y]) => Math.min(...found!.map(([u, v]) => Math.hypot(u - x, v - y))));
  return Math.max(...near) / SIZE.cell;
}
const read = (img: PixelBuffer, more: Partial<Parameters<typeof finishedPuzzle>[3]> = {}) =>
  finishedPuzzle(cv, img, [], { pieceCount: COUNT, grid: GRID, ofPuzzle: true, ...more });
const sorted = (c: Cell[]) => c.map(([x, y]) => `${x},${y}`).sort();

describe('a finished puzzle with a big plain sky', () => {
  it.each([
    ['like the table', {}],
    ['bluish white, as the skyline puzzle’s', { print: under([240, 238, 246]) }],
    ['a little darker than the table', { print: under([214, 210, 201]) }],
    ['like the table, in light that falls off', { light: (u: number, v: number) => 1 - 0.3 * u * v }],
    ['grey on a grey table', { table: [128, 128, 126] as Rgb, print: under([125, 126, 126]) }],
    ['brown on a brown table', { table: [96, 66, 44] as Rgb, print: under([94, 66, 45]) }],
    ['pale on a dark table', { table: [40, 42, 46] as Rgb, print: under([226, 224, 226]) }],
    ['with faint seams', { print: under([240, 238, 246]), seam: 0.75 }],
  ] as Array<[string, Partial<DrawnPuzzle>]>)('is read: %s', (_, d) => {
    const p = draw(d);
    expect(off(puzzleByNet(cv, p.img, COUNT), p)).toBeLessThan(0.5);
    const g = read(p.img)!;
    expect([g.cols, g.rows, g.gaps.length]).toEqual([12, 13, 0]);
    expect(off(g.cornersPx, p)).toBeLessThan(0.1);
  });

  it('is read with its holes, also at the edge and at a corner', () => {
    const p = draw({ print: under([240, 238, 246]), holes: HOLES });
    const g = read(p.img)!;
    expect([g.cols, g.rows]).toEqual([12, 13]);
    expect(sorted(g.gaps)).toEqual(sorted(HOLES));
    expect(off(g.cornersPx, p)).toBeLessThan(0.1);
  });

  it('is read in a photo taken askew or from the side, and lying across it', () => {
    const p = draw({ print: under([240, 238, 246]), holes: HOLES });
    const { width: W, height: H } = p.img;
    const turned = (deg: number) => {
      const [c, s] = [0.82 * Math.cos((deg * Math.PI) / 180), 0.82 * Math.sin((deg * Math.PI) / 180)];
      return ([x, y]: Vec2): Vec2 => [W / 2 + c * (x - W / 2) - s * (y - H / 2), H / 2 + s * (x - W / 2) + c * (y - H / 2)];
    };
    for (const [how, to] of [
      ['askew', turned(7)],
      ['from the side', ([x, y]: Vec2): Vec2 => [y > 0 ? x : x > 0 ? 0.9 * W : 0.1 * W, y]],
    ] as Array<[string, (q: Vec2) => Vec2]>) {
      const q = seenFrom(cv, p, to);
      const g = read(q.img)!;
      expect(g, how).not.toBeNull();
      expect([g.cols, g.rows], how).toEqual([12, 13]);
      expect(sorted(g.gaps), how).toEqual(sorted(HOLES));
      expect(off(g.cornersPx, q), how).toBeLessThan(0.12);
    }
    const across = drawPuzzle({ ...SIZE, cols: 13, rows: 12, print: (col, row) => (col < 7 ? { rgb: [240, 238, 246], grain: 1.5 } : colourful(col, row)) });
    const g = read(across.img)!;
    expect([g.cols, g.rows, g.gaps.length]).toEqual([12, 13, 0]);
  });

  it('is read without its grid, and where the grid set for the puzzle is another one', () => {
    const { img } = draw({ print: under([240, 238, 246]) });
    for (const grid of [null, { cols: 26, rows: 6 }]) {
      const g = read(img, { grid })!;
      expect([g.cols, g.rows].sort((a, b) => a - b)).toEqual([12, 13]);
    }
  });

  it('is read whole with half of a side’s pieces missing, not a row or a column shorter; with its grid and without', () => {
    // (They were what an independent review found: half of the top row missing, and the app said that every spot has a piece.)
    const size = { cols: 20, rows: 19, cell: 50, margin: 2.6 };
    const some = (n: number): number[] => Array.from({ length: n }, (_, i) => i).filter((i) => (i * 7) % 11 < 6);
    for (const [name, holes] of [
      ['top', some(20).map((c): Cell => [c, 0])],
      ['right', some(19).map((r): Cell => [19, r])],
      ['left', some(19).map((r): Cell => [0, r])],
    ] as Array<[string, Cell[]]>) {
      const p = drawPuzzle({ ...size, holes, print: (c, r) => (r < 8 ? { rgb: [206, 216, 230], grain: 1.5 } : colourful(c, r)) });
      for (const grid of [null, { cols: 20, rows: 19 }]) {
        const g = finishedPuzzle(cv, p.img, [], { pieceCount: 380, grid, ofPuzzle: true })!;
        expect(g, name).not.toBeNull();
        expect([g.cols, g.rows], name).toEqual([20, 19]);
        expect(sorted(g.gaps), name).toEqual(sorted(holes));
      }
    }
  });

  it('is read with loose pieces against it, and a box', () => {
    const p = draw({ print: under([240, 238, 246]), margin: 3.4 });
    const [[x0, y0], , [x1, y1]] = p.corners as [Vec2, Vec2, Vec2, Vec2];
    lay(p.img, [
      cutPiece(12, [x1 + 34, y0 + 260], 20, [120, 84, 62]),
      cutPiece(30, [x0 + 300, y1 + 36], 65, [92, 104, 128]),
      cutPiece(33, [x0 - 35, y0 + 90], 40, [238, 236, 244]),
      { ...rect(0, y1 - 40, 150, y1 + 160), rgb: [60, 72, 105], shadow: { px: 6, dark: 0.7 } },
    ]);
    const g = read(p.img)!;
    expect(g).not.toBeNull();
    expect([g.cols, g.rows, g.gaps.length]).toEqual([12, 13, 0]);
    expect(off(g.cornersPx, p)).toBeLessThan(0.1);
  });
});

describe('no finished puzzle', () => {
  it('when the photo cuts it off', () => {
    const { img, corners } = draw({ print: under([240, 238, 246]) });
    const [[x0, y0], , [x1, y1]] = corners as [Vec2, Vec2, Vec2, Vec2];
    const [w, h] = [img.width, img.height];
    for (const [x, y, right, bottom] of [
      [0, 0, x1 - 90, h],
      [x0 + 90, 0, w, h],
      [0, y0 + 90, w, h],
      [0, 0, w, y1 - 90],
    ].map((v) => v.map(Math.round)) as Array<[number, number, number, number]>)
      expect(read(cropBuffer(img, 4, x, y, right - x, bottom - y)), `${x},${y} to ${right},${bottom}`).toBeNull();
  });

  it('in a net of squares without knobs, as tiles, a cutting mat or a squared cloth have it', () => {
    for (const [cols, rows, cell, rgb, line] of [
      [40, 25, 45, () => [200, 180, 160], [160, 144, 128]],
      [28, 36, 50, () => [96, 132, 104], [214, 226, 216]],
      [28, 36, 50, (i: number, j: number) => colourful(i, j).rgb, [60, 58, 56]],
    ] as Array<[number, number, number, (i: number, j: number) => Rgb, Rgb]>) {
      const at = (x: number, y: number) => [(x - 160) % cell, (y - 160) % cell];
      const net: Thing = {
        ...rect(160, 160, 160 + cols * cell, 160 + rows * cell),
        rgb: (x, y) => (at(x, y).some((v) => v < 2) ? line : rgb(Math.floor((x - 160) / cell), Math.floor((y - 160) / cell))),
      };
      const img = drawTable([net], { width: cols * cell + 320, height: rows * cell + 320, noise: 3 });
      expect(puzzleByNet(cv, img, 1000), 'what is there has four sides').not.toBeNull();
      for (const grid of [null, { cols, rows }])
        expect(finishedPuzzle(cv, img, [], { pieceCount: 1000, grid, ofPuzzle: true }), `${cols} × ${rows}, grid ${Boolean(grid)}`).toBeNull();
    }
  });

  it('on a table with loose pieces, with a box, or with nothing on it', () => {
    const loose = Array.from({ length: 70 }, (_, i) => cutPiece(i, [90 + 140 * (i % 10), 90 + 140 * Math.floor(i / 10)], 37 * i, colourful(i, 3 * i).rgb));
    const box: Thing = { ...rect(300, 200, 1300, 950), rgb: (x, y) => [90 + (x % 60), 80 + (y % 50), 120] };
    for (const things of [loose, [box], [], [...loose, box]]) {
      const img = drawTable(things);
      for (const pieceCount of [156, 1000]) {
        const r = finishedPuzzle(cv, img, [], { pieceCount, grid: null, ofPuzzle: true });
        expect(r && [r.cols, r.rows], `${things.length} things, ${pieceCount} pieces`).toBeNull();
      }
    }
  });
});

describe('alignToSeams', () => {
  it('moves corners that are up to a third of a piece off onto the seams, and tells the count', () => {
    const p = draw({ print: under([240, 238, 246]), holes: HOLES });
    const d = 0.3 * SIZE.cell;
    for (const [a, b, c, e] of [
      [-d, -d, d, d],
      [d, d, -d, -d],
      [d, -d, d, -d],
      [0, d, 0, -d],
    ] as Array<[number, number, number, number]>) {
      const [tl, tr, br, bl] = p.corners as [Vec2, Vec2, Vec2, Vec2];
      // Each side moved on its own: left, top, right, bottom.
      const moved: Vec2[] = [
        [tl[0] + a, tl[1] + b],
        [tr[0] + c, tr[1] + b],
        [br[0] + c, br[1] + e],
        [bl[0] + a, bl[1] + e],
      ];
      for (const grid of [GRID, null]) {
        const g = alignToSeams(cv, p.img, moved, { pieceCount: COUNT, grid })!;
        expect([g.nX, g.nY]).toEqual([12, 13]);
        expect(off(g.corners, p)).toBeLessThan(0.1);
      }
    }
  });
});

describe('fourSides', () => {
  /** A rectangle's outline, a point per px, turned about its corner; `out`: how far a place along it (0–1 round) sticks out. */
  const outline = (w: number, h: number, deg: number, out: (t: number) => number): number[] => {
    const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    const o: number[] = [];
    const round = 2 * (w + h);
    for (let q = 0; q < round; q++) {
      const d = out(q / round);
      const [x, y] = q < w ? [q, -d] : q < w + h ? [w + d, q - w] : q < 2 * w + h ? [2 * w + h - q, h + d] : [-d, round - q];
      o.push(500 + c * x - s * y, 300 + s * x + c * y);
    }
    return o;
  };
  const corners = (w: number, h: number, deg: number): Vec2[] => {
    const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    return [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ].map(([x, y]): Vec2 => [500 + c * x! - s * y!, 300 + s * x! + c * y!]);
  };

  it('are the sides that most of the outline lies on, with pieces against it and corners missing', () => {
    for (const deg of [0, 5, -20, 33])
      for (const out of [
        () => 0,
        (t: number) => (t > 0.1 && t < 0.18 ? 40 : 0), // a loose piece against the top
        (t: number) => (t > 0.97 || t < 0.03 ? -40 : 0), // a corner missing
        (t: number) => 3 * Math.sin(400 * t), // a ragged edge
      ]) {
        const got = fourSides(outline(700, 900, deg, out), 5)!;
        const want = corners(700, 900, deg);
        for (const [x, y] of want) expect(Math.min(...got.map(([u, v]) => Math.hypot(u - x, v - y))), `${deg}°`).toBeLessThan(6);
      }
  });

  it('no sides for an outline that is too short', () => {
    expect(fourSides([0, 0, 1, 0, 1, 1, 0, 1], 5)).toBeNull();
  });
});
