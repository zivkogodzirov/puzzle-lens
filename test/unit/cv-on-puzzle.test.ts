/**
 * What lies on a finished puzzle (M10 part 11, src/cv/onPuzzle.ts), on drawn puzzles: loose pieces on its print, in its holes and in a plain
 * sky count, its own pieces and shapes in its print don't (piecesOnPuzzle in src/cv/scanFreePixels.ts); and where to look for them by their
 * rims. With more than two of them the empty spots aren't saved (Scan's spotsComplete).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { onPuzzle } from '../../src/cv/onPuzzle';
import { piecesOnPuzzle } from '../../src/cv/scanFreePixels';
import { applyH, fitHomography } from '../../src/geo/homography';
import type { Vec2 } from '../../src/project/types';
import { getCv, type Cv } from '../helpers/cv';
import { colourful, drawPuzzle, lay, seenFrom, type DrawnPuzzle, type PuzzlePhoto } from '../helpers/drawnPuzzle';
import { cutPiece, outlineOf, type CutPiece } from '../helpers/drawnTable';

type Cell = [number, number];
// (A cut piece of the helper is 73 px wide.)
const SIZE = { cols: 12, rows: 13, cell: 73 };
const sky: DrawnPuzzle['print'] = (col, row) => (row < 7 ? { rgb: [240, 238, 246], grain: 1.5 } : colourful(col, row));
const HOLES: Cell[] = [
  [3, 9],
  [4, 9],
  [3, 10],
  [4, 10],
  [8, 3],
];
/** On the puzzle at random (column, row, turn), none lying nearly as one of its own pieces does. */
const LOOSE: Array<[number, number, number]> = [
  [2.4, 2.6, 25],
  [6.6, 5.4, 70],
  [9.7, 2.3, 48],
  [2.5, 7.5, 35],
  [6.4, 9.6, 33],
  [9.5, 8.5, 62],
  [7.4, 11.5, 140],
];

let cv: Cv;
beforeAll(async () => {
  cv = await getCv();
});

const draw = (d: Partial<DrawnPuzzle> = {}) => drawPuzzle({ ...SIZE, print: colourful, ...d });
const gridOf = ({ corners }: Pick<PuzzlePhoto, 'corners'>, gaps: Cell[] = []) => ({
  cornersPx: corners as Array<[number, number]>,
  cols: SIZE.cols,
  rows: SIZE.rows,
  gaps,
});
/** The photo px of a place on the puzzle (in pieces). */
const placeIn = ({ corners }: Pick<PuzzlePhoto, 'corners'>) => {
  const H = fitHomography(
    [
      [0, 0],
      [SIZE.cols, 0],
      [SIZE.cols, SIZE.rows],
      [0, SIZE.rows],
    ],
    corners,
  )!;
  return (u: number, v: number): Vec2 => applyH(H, [u, v]);
};
const looseAt = (p: PuzzlePhoto, places = LOOSE): CutPiece[] =>
  places.map(([u, v, turn], i) => cutPiece(11 + 7 * i, placeIn(p)(u, v).map(Math.round) as [number, number], turn, colourful(3 * i + 1, 5 * i + 2).rgb));
const found = (outlines: number[][]) => outlines.map((outlineImg) => ({ outlineImg, flags: {} }));
/** The outline of some of the puzzle's own pieces (a part of them where `keep`). */
const own = (p: PuzzlePhoto, ids: number[], keep: (x: number, y: number) => boolean = () => true): number[] => {
  const { width: W, height: H } = p.img;
  const has = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && ids.includes(p.owner[y * W + x]!) && keep(x, y);
  return outlineOf(cv, { has, box: [0, 0, W, H] });
};

/** How many loose pieces are counted on it. */
const count = (...a: Parameters<typeof piecesOnPuzzle>) => piecesOnPuzzle(...a).pieces;

describe('loose pieces lying on a finished puzzle', () => {
  it.each([
    ['on its print', {}, 7],
    ['on a plain sky', { print: sky }, 7],
    // (Where a seam hardly shows, dark print on a loose piece can look like one.)
    ['with hardly visible seams', { seam: 0.75 }, 6],
  ] as Array<[string, Partial<DrawnPuzzle>, number]>)('count, turned any way: %s', (_, d, atLeast) => {
    const p = draw(d);
    const loose = looseAt(p);
    lay(p.img, loose);
    const n = count(p.img, found(loose.map((t) => t.o)), gridOf(p));
    expect(n).toBeGreaterThanOrEqual(atLeast);
    expect(n).toBeLessThanOrEqual(LOOSE.length);
  });

  it('count in its holes, too, and in a photo taken from the side', () => {
    const p = draw({ holes: HOLES });
    const loose = looseAt(p, [
      [4.1, 10.1, 30],
      [8.5, 3.45, 62],
    ]);
    lay(p.img, loose);
    expect(piecesOnPuzzle(p.img, found(loose.map((t) => t.o)), gridOf(p, HOLES))).toEqual({ pieces: 2, inHoles: true });
    const { width: W } = p.img;
    const to = ([x, y]: Vec2): Vec2 => [y > 0 ? x : x > 0 ? 0.92 * W : 0.08 * W, y];
    const q = seenFrom(cv, p, to);
    const M = fitHomography(p.corners, q.corners)!;
    const outlines = loose.map(({ o }) => o.flatMap((v, i) => (i % 2 ? [] : applyH(M, [v, o[i + 1]!]))));
    expect(count(q.img, found(outlines), gridOf(q, HOLES))).toBe(2);
  });

  it('its own pieces don’t: whole, a part of one, or halves of two with the seam between them', () => {
    for (const print of [colourful, sky]) {
      const p = draw({ print });
      const at = placeIn(p);
      const id = (c: number, r: number) => r * SIZE.cols + c;
      const outlines: number[][] = [];
      for (const [c, r] of [
        [2, 2],
        [5, 4],
        [8, 9],
        [3, 11],
      ] as Cell[]) {
        const [[x0, y0], [x1, y1]] = [at(c, r), at(c + 1, r + 1)] as [Vec2, Vec2];
        outlines.push(own(p, [id(c, r)]));
        outlines.push(own(p, [id(c, r)], (x) => x < x0 + 0.8 * (x1 - x0)));
        // Cut off slantwise, as where a dark line of the print runs across it.
        for (const share of [1.2, 1.35]) outlines.push(own(p, [id(c, r)], (x, y) => (x - x0) / (x1 - x0) + (y - y0) / (y1 - y0) < share));
        for (const share of [0.65, 0.8]) outlines.push(own(p, [id(c, r)], (x, y) => (x - x0) / (x1 - x0) + 0.5 * ((y - y0) / (y1 - y0)) > 1.3 - share));
        outlines.push(own(p, [id(c, r), id(c + 1, r)], (x) => x > (x0 + x1) / 2 && x < (x0 + x1) / 2 + (x1 - x0)));
        outlines.push(own(p, [id(c, r), id(c, r + 1)], (_x, y) => y > (y0 + y1) / 2 && y < (y0 + y1) / 2 + (y1 - y0)));
      }
      expect(count(p.img, found(outlines), gridOf(p))).toBe(0);
    }
  });

  it('nor does one beside it, one at its very edge, a scrap, or one found only in part or cut off by the photo', () => {
    const p = draw();
    const loose = looseAt(p, [
      [-0.8, 5.4, 25], // beside it
      [0.6, 8.5, 25], // half a piece in
      [6.4, 6.5, 25],
    ]);
    lay(p.img, loose);
    const [beside, edge, on] = loose.map((t) => t.o) as [number[], number[], number[]];
    const [x, y] = placeIn(p)(6.4, 6.5);
    const scrap = on.map((v, i) => (i % 2 ? y + 0.6 * (v - y) : x + 0.6 * (v - x)));
    expect(count(p.img, found([beside, edge, scrap]), gridOf(p))).toBe(0);
    expect(
      count(
        p.img,
        [
          { outlineImg: on, flags: { part: true } },
          { outlineImg: on, flags: { cut: true } },
        ],
        gridOf(p),
      ),
    ).toBe(0);
    expect(piecesOnPuzzle(p.img, found([on]), gridOf(p))).toEqual({ pieces: 1, inHoles: false });
  });
});

describe('where something may lie on the puzzle', () => {
  const cellsOf = (p: Pick<PuzzlePhoto, 'img' | 'corners'>, gaps: Cell[] = []) => {
    const H = fitHomography(p.corners, [
      [0, 0],
      [SIZE.cols, 0],
      [SIZE.cols, SIZE.rows],
      [0, SIZE.rows],
    ])!;
    return onPuzzle(p.img, gridOf(p, gaps))
      .places()
      .map((q) =>
        applyH(H, [q.reduce((n, v) => n + v[0], 0) / 4, q.reduce((n, v) => n + v[1], 0) / 4])
          .map(Math.floor)
          .join(),
      );
  };

  it('hardly anywhere on a puzzle with nothing on it, with a plain sky or without, and not at its holes', () => {
    for (const p of [draw(), draw({ print: sky }), draw({ print: sky, holes: HOLES })]) {
      const gaps = p.owner.includes(HOLES[0]![1] * SIZE.cols + HOLES[0]![0]) ? [] : HOLES;
      const places = cellsOf(p, gaps);
      // (Where dark print meets dark print a seam hardly shows.)
      expect(places.length).toBeLessThan(0.1 * SIZE.cols * SIZE.rows);
      expect(places.filter((c) => gaps.map(String).includes(c))).toEqual([]);
    }
  });

  it('where loose pieces hide the seams, or lie in the holes', () => {
    const p = draw({ print: sky, holes: HOLES });
    lay(
      p.img,
      looseAt(p, [
        // A heap on the sky, round the piece at column 9, row 4 …
        [9, 4, 40],
        [10, 4, 52],
        [9, 5, 38],
        [10, 5, 45],
        // … and one in the holes at the bottom.
        [3.6, 10.5, 40],
      ]),
    );
    // (Two of those holes are under it: only the other ones show the table.)
    const places = cellsOf(p, [
      [3, 9],
      [4, 9],
      [8, 3],
    ]);
    expect(places).toEqual(expect.arrayContaining(['3,10', '9,4']));
  });

  it('and whether something lies in the holes for sure, though no outline of it was found', () => {
    for (const print of [sky, colourful]) {
      const p = draw({ print, holes: HOLES });
      expect(onPuzzle(p.img, gridOf(p, HOLES)).filled()).toBe(false);
      lay(p.img, looseAt(p, [[3.9, 10.2, 40]]));
      // (The holes under it are not found: no table shows there.)
      const seen = HOLES.filter(([c, r]) => c === 8 || (c === 3 && r === 9));
      expect(onPuzzle(p.img, gridOf(p, seen)).filled()).toBe(true);
    }
    expect(onPuzzle(draw().img, gridOf(draw())).filled()).toBe(false);
  });
});
