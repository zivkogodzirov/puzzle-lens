/**
 * The holes of a nearly finished puzzle (M10 part 10, emptyCells in src/cv/assembledGrid.ts), on drawn puzzles: the light on the table
 * differs from one end to the other, and a plain sky in the table's own colour is no hole. (The owner's photos: cv-assembled-grid.test.ts,
 * cv-real-nearly-finished.test.ts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readAssembledGrid } from '../../src/cv/assembledGrid';
import { finishedPuzzle } from '../../src/cv/scanFreePixels';
import { getCv, type Cv } from '../helpers/cv';
import { colourful, drawPuzzle, type DrawnPuzzle, type PuzzlePhoto, type Rgb } from '../helpers/drawnPuzzle';
import { gaussianBlur } from '../helpers/images';

type Cell = [number, number];
/** Almost the table's own colour (236, 232, 222). */
const SKY: Rgb = [229, 224, 219];
const sky =
  (rows: number, rgb = SKY, grain = 1.5): DrawnPuzzle['print'] =>
  (col, row) =>
    row < rows ? { rgb, grain } : colourful(col, row);
/** A third darker at the bottom than at the top. */
const falls = (_: number, v: number) => 1 - 0.3 * v;
/** A lamp's reflection on the puzzle, white in its middle. */
const lamp = (u: number, v: number) => 330 * Math.exp(-(((u - 0.55) / 0.09) ** 2) - ((v - 0.35) / 0.08) ** 2);
/** A group of four, a pair, and three on their own. */
const HOLES: Cell[] = [
  [2, 9],
  [3, 9],
  [2, 10],
  [3, 10],
  [9, 3],
  [9, 4],
  [8, 11],
  [6, 1],
  [4, 6],
];
const SIZE = { cols: 12, rows: 13, cell: 62 };

let cv: Cv;
beforeAll(async () => {
  cv = await getCv();
});

/** `then`: what happens to the photo. */
function read(d: Omit<DrawnPuzzle, 'cols' | 'rows' | 'cell'> & Partial<DrawnPuzzle>, then: (p: PuzzlePhoto) => PuzzlePhoto['img'] = (p) => p.img) {
  const p: DrawnPuzzle = { ...SIZE, ...d };
  const photo = drawPuzzle(p);
  const g = readAssembledGrid(cv, then(photo), photo.corners, { pieceCount: p.cols * p.rows, grid: { cols: p.cols, rows: p.rows } })!;
  expect([g.cols, g.rows]).toEqual([p.cols, p.rows]);
  return g;
}
const sorted = (c: Cell[]) => c.map(([x, y]) => `${x},${y}`).sort();
const changed = ({ img }: Pick<PuzzlePhoto, 'img'>, by: (v: number, x: number, y: number) => number): PuzzlePhoto['img'] => {
  const data = new Uint8Array(img.data);
  for (let p = 0; p < data.length; p++)
    if (p % 4 < 3) data[p] = Math.max(0, Math.min(255, by(data[p]!, (p >> 2) % img.width, Math.floor((p >> 2) / img.width))));
  return { ...img, data };
};

describe('the holes of a drawn puzzle', () => {
  it.each([
    ['in even light', {}],
    ['in light that falls off', { light: falls }],
    ['with a lamp on the puzzle', { glare: lamp }],
    ['on a dark table', { light: falls, table: [70, 60, 54] as Rgb }],
    ['45 px per piece', { light: falls, cell: 45 }],
    ['80 px per piece', { light: falls, cell: 80 }],
  ] as Array<[string, Partial<DrawnPuzzle>]>)('are all found, and nothing else: %s', (_, more) => {
    expect(sorted(read({ print: colourful, holes: HOLES, ...more }).gaps)).toEqual(sorted(HOLES));
  });

  it('are found with the puzzle lying across the photo, too', () => {
    const turned = HOLES.map(([c, r]): Cell => [r, c]);
    expect(sorted(read({ cols: 13, rows: 12, print: colourful, holes: turned, light: falls }).gaps)).toEqual(sorted(turned));
  });

  it('have the sides that the pieces round them give, also where the table is a third darker', () => {
    const g = read({ print: colourful, holes: HOLES, light: falls });
    const e = read({ print: colourful, holes: HOLES });
    const sides = (q: typeof g) => new Map(q.gaps.map((c, i) => [`${c}`, q.gapSides[i]]));
    expect(sides(g)).toEqual(sides(e));
    expect(g.gapSides.join('')).not.toContain('?');
  });
});

describe('a single piece as plain and as near the tint of the table', () => {
  /** Pale pieces among the others, each on its own, darker than the table by this. */
  const pale = (dark: number[]): DrawnPuzzle['print'] => {
    const at = new Map(
      [
        [2, 2],
        [6, 3],
        [9, 6],
        [3, 8],
        [7, 10],
      ].map(([c, r], i) => [`${c},${r}`, dark[i % dark.length]!]),
    );
    return (c, r) => {
      const d = at.get(`${c},${r}`);
      return d ? { rgb: [236 * d, 232 * d, 222 * d], grain: 1.5 } : colourful(c, r);
    };
  };

  it('is no hole, with and without holes elsewhere', () => {
    const print = pale([0.75, 0.8, 0.85, 0.88, 0.9]);
    expect(read({ print }).gaps).toEqual([]);
    // Nor where the light falls off, so that the table has its colour at another place.
    for (const light of [falls, (u: number) => 1 - 0.3 * u, (u: number, v: number) => 1.1 - 0.2 * u - 0.2 * v])
      for (const d of [0.75, 0.8, 0.85]) expect(read({ print: pale([d]), light }).gaps, `× ${d}`).toEqual([]);
    const holes: Cell[] = [
      [1, 5],
      [10, 9],
      [10, 10],
    ];
    expect(sorted(read({ print, holes }).gaps)).toEqual(sorted(holes));
  });

  it('is no hole either when the pieces round it are missing', () => {
    const print: DrawnPuzzle['print'] = (c, r) => (r < 5 ? { rgb: [205, 201, 192], grain: 1.5 } : colourful(c, r));
    const holes: Cell[] = [
      [3, 1],
      [2, 2],
      [4, 2],
      [3, 3],
      [8, 2],
      [9, 2],
    ];
    expect(sorted(read({ print, holes }).gaps)).toEqual(sorted(holes));
  });
});

describe('a photo of the puzzle, and one of loose pieces', () => {
  /** A drawn puzzle as the scan sees it: its area in the photo, and what it is taken for. */
  const seen = (share: number, light?: DrawnPuzzle['light'], ofPuzzle?: boolean) => {
    const all = Array.from({ length: SIZE.cols * SIZE.rows }, (_, i): Cell => [i % SIZE.cols, Math.floor(i / SIZE.cols)]);
    // Missing in patches, never at the puzzle's edge.
    const holes = all.filter(([c, r]) => c > 0 && r > 0 && c < SIZE.cols - 1 && r < SIZE.rows - 1).slice(0, Math.round(share * all.length));
    const { img, corners } = drawPuzzle({ ...SIZE, print: colourful, holes, light });
    const region = { kind: 'assembled' as const, outlineImg: corners.flat(), outlineMm: [], areaMm2: 0 };
    return finishedPuzzle(cv, img, [region], { pieceCount: all.length, grid: { cols: SIZE.cols, rows: SIZE.rows }, ofPuzzle })?.gaps.length ?? null;
  };

  it('with up to a tenth of its pieces missing it is the puzzle in both', () => {
    expect(seen(0.08)).toBe(12);
    expect(seen(0.08, undefined, true)).toBe(12);
  });

  it('with a fifth missing only when the photo was taken of the puzzle: else the loose pieces beside it are added, as before', () => {
    expect(seen(0.2, undefined, true)).toBe(31);
    expect(seen(0.2)).toBeNull();
    expect(seen(0.35, undefined, true)).toBeNull();
  });
});

describe('a plain sky in the colour of the table', () => {
  it.each([
    ['in even light', {}],
    ['in light that falls off', { light: falls }],
    ['at the dark end', { light: falls, print: (c: number, r: number) => (r > 7 ? { rgb: SKY, grain: 1.5 } : colourful(c, r)) }],
    ['with a lamp on it', { light: falls, glare: lamp }],
    ['with faint seams', { light: falls, seam: 0.75 }],
    ['with some grain', { light: falls, print: sky(5, SKY, 4) }],
    ['bluish, on a white table', { light: falls, table: [240, 240, 238] as Rgb, print: sky(5, [226, 232, 240]) }],
    ['45 px per piece', { light: falls, cell: 45 }],
  ] as Array<[string, Partial<DrawnPuzzle>]>)('has no holes when it is complete: %s', (_, more) => {
    expect(read({ print: sky(5), ...more }).gaps).toEqual([]);
  });

  it("is reported as spots where the app can't tell; a puzzle without such a sky has none", () => {
    // All 60 pieces of it in even light, those in the light of the table round the puzzle when it falls off.
    expect(read({ print: sky(5) }).unsure).toBe(60);
    expect(read({ print: sky(5), light: falls }).unsure).toBeGreaterThan(20);
    // One of them missing: not found, so the puzzle must not be called complete.
    const one = read({ print: sky(5), holes: [[4, 2]] });
    expect(one.gaps).toEqual([]);
    expect(one.unsure).toBe(60);
    expect(read({ print: colourful }).unsure).toBe(0);
    expect(read({ print: colourful, holes: HOLES, light: falls }).unsure).toBe(0);
  });

  it('a little darker than the table: a single missing piece in it is found', () => {
    const darker = SKY.map((v) => v * 0.93) as Rgb;
    expect(
      sorted(
        read({
          print: sky(5, darker),
          holes: [
            [4, 2],
            [9, 8],
          ],
        }).gaps,
      ),
    ).toEqual(['4,2', '9,8']);
  });

  it('with holes in and below it: no piece of it is taken for one, and two side by side are found', () => {
    const holes: Cell[] = [
      [4, 2],
      [5, 2],
      [3, 9],
      [9, 11],
    ];
    expect(sorted(read({ print: sky(5), holes, light: falls }).gaps)).toEqual(sorted(holes));
    // One alone in such a sky can't be told from a piece: left out, not guessed.
    const alone: Cell[] = [[8, 2], ...holes];
    const got = sorted(read({ print: sky(5), holes: alone, light: falls }).gaps);
    expect(got.filter((c) => !sorted(alone).includes(c))).toEqual([]);
    expect(got).toEqual(expect.arrayContaining(sorted(holes)));
  });
});

describe('the holes in and beside a plain sky (M10 part 11)', () => {
  /** A little bluish, on the cream table: as the skyline puzzle's. */
  const PALE: Rgb = [240, 238, 246];
  /** Single ones and a pair in the sky, and two below it. */
  const SOME: Cell[] = [
    [2, 1],
    [6, 2],
    [7, 2],
    [10, 3],
    [3, 9],
    [9, 11],
  ];
  const soft = (sigma: number) => (p: PuzzlePhoto) => gaussianBlur(cv, p.img, 4, sigma);

  it.each([
    ['as it is', undefined],
    ['blurred', soft(2.2)],
    ['taken in the dark', (p: PuzzlePhoto) => changed(p, (v) => 0.5 * v)],
    ['blurred, in the dark', (p: PuzzlePhoto) => changed({ img: soft(1.5)(p) }, (v) => 0.5 * v)],
  ] as Array<[string, ((p: PuzzlePhoto) => PuzzlePhoto['img']) | undefined]>)('are found, single ones too, and no piece is taken for one: %s', (_, then) => {
    expect(sorted(read({ print: sky(5, PALE), holes: SOME }, then).gaps)).toEqual(sorted(SOME));
    expect(read({ print: sky(5, PALE) }, then).gaps).toEqual([]);
    // In the table's own colour there are none when nothing is missing, whatever the photo.
    expect(read({ print: sky(5) }, then).gaps).toEqual([]);
  });

  it('in a darker photo still, where sky and table look the same: the single ones may be empty, none is passed over in silence', () => {
    const { cols, rows, cell } = SIZE;
    const p = drawPuzzle({ ...SIZE, print: sky(5, PALE), holes: SOME });
    const g = readAssembledGrid(
      cv,
      changed(p, (v) => 0.35 * v),
      p.corners,
      { pieceCount: cols * rows, grid: { cols, rows } },
    )!;
    const [x0, y0] = p.corners[0]!;
    const maybe = g.unsurePx.map(([x, y]) => `${Math.floor((x - x0) / cell)},${Math.floor((y - y0) / cell)}`);
    expect(g.gaps.map(String).filter((c) => !SOME.map(String).includes(c))).toEqual([]);
    expect([...g.gaps.map(String), ...maybe]).toEqual(expect.arrayContaining(SOME.map(String)));
    expect(maybe).toHaveLength(g.unsure);
  });

  it('are found on a table with a grain, which changes the light as much as a faint seam does', () => {
    const holes: Cell[] = [...SOME, [3, 10], [9, 6], [10, 6]];
    for (const way of [0, 1]) {
      const wood = (p: PuzzlePhoto) =>
        changed(p, (v, x, y) =>
          p.owner[y * p.img.width + x]! >= 0 ? v : v + 7 * Math.sin((2 * Math.PI * ((way ? x : y) + 5 * Math.sin((way ? y : x) / 90))) / 22),
        );
      expect(sorted(read({ print: colourful, seam: 0.7, holes }, wood).gaps), `way ${way}`).toEqual(sorted(holes));
    }
  });

  it('two pieces of a sky in the table’s colour are none, though the seam between them doesn’t show on some of its length', () => {
    // The light comes along the seams across: left and right of the knob nothing is left of them.
    const lit = (p: PuzzlePhoto) => {
      const margin = p.corners[0]![0];
      return changed(p, (v, x, y) => {
        const [u, w] = [(x - margin) / SIZE.cell, (y - margin) / SIZE.cell];
        const straight = Math.abs(w - Math.round(w)) < 0.04 && Math.abs(u - Math.floor(u) - 0.5) > 0.2;
        return straight && w > 0.5 && w < 5.5 && v < 215 ? 219 : v;
      });
    };
    const g = read({ print: sky(6) }, lit);
    expect(g.gaps).toEqual([]);
    expect(g.unsure).toBeGreaterThan(50);
  });
});
