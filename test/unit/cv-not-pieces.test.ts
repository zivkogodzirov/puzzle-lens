/**
 * Outlines that are no pieces (M10 part 10, src/cv/notPieces.ts and onlyPieces in src/cv/pieceFinder.ts), on drawn tables: a coin, a part
 * of one, and patches of bare table. No piece may go with them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { bareTable, coinsAt, isOnCoin, isRound, shareOn } from '../../src/cv/notPieces';
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import { scanMarkerless } from '../../src/cv/scanMarkerless';
import { cvCounters } from '../../src/cv/scope';
import type { Vec2 } from '../../src/project/types';
import { withCoin } from '../helpers/coinImage';
import { getCv, type Cv } from '../helpers/cv';
import {
  asSmall,
  cutPiece,
  DARK,
  drawTable,
  findOn,
  inOutline,
  measure,
  outlineOf,
  PINK,
  TABLE,
  type CutPiece,
  type Point,
  type Rgb,
  type Thing,
} from '../helpers/drawnTable';

const PALE: Rgb = [203, 190, 182];
const COLOURS: Rgb[] = [DARK, PINK, [150, 110, 90], [225, 220, 216], PALE];
/** 12 loose pieces, with room for a coin at (800, 640). */
const LOOSE: CutPiece[] = [
  [200, 200],
  [520, 180],
  [840, 210],
  [1160, 190],
  [1440, 230],
  [230, 600],
  [500, 620],
  [1130, 610],
  [1430, 640],
  [300, 1000],
  [800, 1010],
  [1300, 1000],
].map((at, i) => cutPiece(i * 3 + 1, at as Point, 17 * i, COLOURS[i % COLOURS.length]!));
const COIN: Point = [800, 640];
const MM = 4; // px per mm of a drawn table

let cv: Cv;
beforeAll(async () => {
  cv = await getCv();
});

const flat = (n: number, at: (t: number) => Vec2) => Array.from({ length: n }, (_, i) => at((2 * Math.PI * i) / n)).flat();
const points = (o: number[]) => Array.from({ length: o.length / 2 }, (_, i): Vec2 => [o[2 * i]!, o[2 * i + 1]!]);
const none = new Uint8Array(1600 * 1200);

describe('a coin', () => {
  it('is told by its outline: a circle, also seen at a slant or traced roughly; none of 80 pieces is one, at any turn', () => {
    expect(isRound(flat(90, (t) => [500 + 47 * Math.cos(t), 400 + 47 * Math.sin(t)]))).toBe(true);
    expect(isRound(flat(90, (t) => [500 + 47 * Math.cos(t), 400 + 40 * Math.sin(t)]))).toBe(true);
    expect(isRound(flat(90, (t) => [500 + (47 + 1.5 * Math.sin(9 * t)) * Math.cos(t), 400 + (47 + 1.5 * Math.sin(9 * t)) * Math.sin(t)]))).toBe(true);
    for (let die = 0; die < 80; die++)
      for (const turn of [0, 30, 45]) expect(isRound(cutPiece(die, [300, 300], turn, DARK).o), `piece ${die} at ${turn}°`).toBe(false);
  });

  it.each(['brass', 'silver', 'shiny-brass'] as const)('lying among the pieces (%s, 18 to 27 mm) is not counted, and every piece is', (metal) => {
    for (const mm of [18, 23.5, 27]) {
      const { pieces } = findOn(cv, withCoin(drawTable(LOOSE), COIN, mm * MM, metal));
      const at = `${metal}, ${mm} mm`;
      expect(pieces.filter((p) => inOutline(p.outlineImg, ...COIN)).length, at).toBe(0);
      expect(LOOSE.filter((q) => !pieces.some((p) => inOutline(p.outlineImg, measure(q.o).x, measure(q.o).y))).length, `pieces lost, ${at}`).toBe(0);
      expect(pieces.length, at).toBe(LOOSE.length);
    }
  });

  it('with a highlight at its rim in the colour of the table, like a hollow, is not counted (IMG_9383)', () => {
    for (const mm of [20, 23.5, 27])
      for (const [off, size] of [
        [0.85, 0.35],
        [0.9, 0.42],
      ] as const) {
        const [[cx, cy], r] = [COIN, (mm / 2) * MM];
        const shiny = (x: number, y: number) => Math.hypot(x - cx + 0.77 * off * r, y - cy + 0.64 * off * r) < size * r;
        const coin: Thing = {
          has: (x, y) => Math.hypot(x - cx, y - cy) < r,
          box: [cx - r - 8, cy - r - 8, cx + r + 8, cy + r + 8],
          rgb: (x, y) => (shiny(x, y) ? TABLE : [196, 168, 92]),
          rim: { px: 1.5, dark: (x, y) => (shiny(x, y) ? 1 : 0.7) },
          shadow: { px: 2, dark: 0.85 },
        };
        const { pieces } = findOn(cv, drawTable([...LOOSE, coin]));
        expect(pieces.length, `${mm} mm, highlight of ${size}`).toBe(LOOSE.length);
        expect(pieces.filter((p) => inOutline(p.outlineImg, cx + 0.4 * r, cy + 0.4 * r))).toEqual([]);
      }
  });

  it('is found from an outline that has only a part of it; what has the rest of it goes, too, when only table is left there', () => {
    const before = cvCounters.liveScoped;
    const [cx, cy] = COIN;
    // Cut through its middle: its left half, and its right half with something beside it.
    const left = points(flat(24, (t) => [cx - 47 * Math.sin(t / 2), cy - 47 * Math.cos(t / 2)]));
    const right: Vec2[] = [
      [cx, cy - 47],
      [cx + 120, cy - 40],
      [cx + 120, cy + 40],
      [cx, cy + 47],
    ];
    const bare = asSmall(withCoin(drawTable(LOOSE), COIN, 23.5 * MM, 'brass'));
    const [coin, ...more] = coinsAt(cv, bare, [{ o: left, flags: { cut: false, split: true } }], MM);
    expect(more).toEqual([]);
    expect(Math.hypot(coin!.x - cx, coin!.y - cy)).toBeLessThan(4);
    expect(Math.abs(2 * coin!.r - 23.5 * MM)).toBeLessThan(6);
    expect(shareOn(left.flat(), coin!)).toBeGreaterThan(0.95);
    expect(shareOn(right.flat(), coin!)).toBeGreaterThan(0.25);
    const PIECE = 330 * MM * MM;
    expect(isOnCoin(bare, left, none, coin!, MM, PIECE)).toBe(true);
    expect(isOnCoin(bare, right, none, coin!, MM, PIECE)).toBe(true);
    // A piece beside it: that outline has more than table in it.
    const piece = asSmall(withCoin(drawTable([...LOOSE, cutPiece(3, [cx + 90, cy], 0, [150, 110, 90])]), COIN, 23.5 * MM, 'brass'));
    expect(isOnCoin(piece, right, none, coin!, MM, PIECE)).toBe(false);
    // Not looked for at a whole piece's outline; and where it is, a piece is never taken for one.
    expect(coinsAt(cv, bare, [{ o: points(LOOSE[0]!.o), flags: { cut: false } }], MM)).toEqual([]);
    const all = LOOSE.map((p) => ({ o: points(p.o), flags: { cut: false, split: true } }));
    expect(coinsAt(cv, asSmall(drawTable(LOOSE)), all, MM)).toEqual([]);
    expect(cvCounters.liveScoped).toBe(before);
  });

  it('takes no piece with it that touches it, or lies on it with an edge', () => {
    for (const metal of ['brass', 'silver'] as const)
      for (const [far, turn] of [
        [86, 10],
        [82, 40],
        [74, 25],
        [66, 70],
      ] as const) {
        // To the right of the coin, nearer and nearer; the last two lie on it.
        const near = cutPiece(9, [COIN[0] + far, COIN[1]], turn, DARK);
        const bare = withCoin(drawTable(LOOSE), COIN, 23.5 * MM, metal);
        const on = drawTable([near], { table: [0, 0, 0], noise: 0 });
        // The piece on top of the coin's picture.
        for (let p = 0; p < bare.width * bare.height; p++) {
          const [x, y] = [p % bare.width, Math.floor(p / bare.width)];
          if (near.has(x, y)) for (let c = 0; c < 3; c++) bare.data[4 * p + c] = on.data[4 * p + c]!;
        }
        const { pieces } = scanMarkerless(cv, bare, { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview', table: null });
        const m = measure(near.o);
        const at = `${metal}, ${far} px`;
        expect(pieces.filter((p) => inOutline(p.outlineImg, m.x, m.y)).length, at).toBe(1);
        expect(LOOSE.filter((q) => !pieces.some((p) => inOutline(p.outlineImg, measure(q.o).x, measure(q.o).y))).length, at).toBe(0);
        expect(pieces.length, at).toBeLessThanOrEqual(LOOSE.length + 1);
      }
  });
});

describe('a patch of bare table', () => {
  const outlines = LOOSE.map((p) => points(p.o));
  /** A piece's outline where no piece lies. */
  const patch = points(cutPiece(7, [800, 640], 20, PALE).o);
  /** What is taken for table, of the patch and the 12 pieces. */
  const table = (img: PixelBuffer, inside = none) =>
    bareTable(asSmall(img), [patch, ...outlines], inside)
      .map(Number)
      .join('');
  const ONLY_PATCH = '1' + '0'.repeat(LOOSE.length);
  const NOTHING = '0'.repeat(LOOSE.length + 1);

  it('is told by all signs together: no line, no step, the tint of the table, no print; no piece is one, also in the colour of the table', () => {
    expect(table(drawTable(LOOSE))).toBe(ONLY_PATCH);
  });

  it('is seen in uneven light, too: a soft shadow over half of it, and a lamp that falls off', () => {
    for (const light of [(x: number) => 1 - 0.2 / (1 + Math.exp((800 - x) / 60)), (x: number, y: number) => 1.15 - 0.4 * (x / 1600) - 0.2 * (y / 1200)])
      expect(table(drawTable(LOOSE, { light }))).toBe(ONLY_PATCH);
  });

  it('stays when that is not sure: other outlines all round it, a faint tint or print in it, or no pieces to compare its line with', () => {
    expect(table(drawTable(LOOSE), new Uint8Array(1600 * 1200).fill(1))).toBe(NOTHING);
    const soft: Partial<Thing> = { rim: { px: 0, dark: 1 }, shadow: { px: 0, dark: 1 } };
    const tinted = cutPiece(7, [800, 640], 20, [205, 188, 183], soft);
    expect(table(drawTable([...LOOSE, tinted]))).toBe(NOTHING);
    const printed = cutPiece(7, [800, 640], 20, (x, y) => ((Math.floor(x / 9) + Math.floor(y / 9)) % 2 ? [186, 176, 166] : [214, 203, 193]), soft);
    expect(table(drawTable([...LOOSE, printed]))).toBe(NOTHING);
    expect(bareTable(asSmall(drawTable([])), [patch], none)).toEqual([false]);
  });
});

/** How many of these pieces lie in an outline. */
const kept = (img: PixelBuffer, pieces: Array<{ o: number[] }>): number => {
  const found = findOn(cv, img).pieces;
  return pieces.filter((q) => found.some((p) => inOutline(p.outlineImg, measure(q.o).x, measure(q.o).y))).length;
};

describe('no piece goes with them (independent review, 2026-12-24)', () => {
  const PLACES = [0, 1, 2, 3].flatMap((j) => [0, 1, 2, 3, 4].map((i): Point => [170 + 310 * i + 20 * (j % 2), 160 + 290 * j]));
  const light = ([r, g, b]: Rgb) => (r + 2 * g + b) / 4;
  /** 20 pieces in five colours, each as bright as the table. */
  const asBright = (table: Rgb, rim: number, shadow: number) =>
    PLACES.map((at, i) => {
      const c = (
        [
          [60, 72, 105],
          [120, 60, 50],
          [150, 110, 90],
          [70, 110, 70],
          [140, 130, 60],
        ] as Rgb[]
      )[i % 5]!;
      const rgb = c.map((v) => (v * light(table)) / light(c)) as Rgb;
      return cutPiece((i * 7) % 80, at, i * 23, rgb, { rim: { px: 1.5, dark: rim }, shadow: { px: shadow < 1 ? 3 : 0, dark: shadow } });
    });

  it.each([
    // The numbers are those without these rules: on dark tables a few pieces with a faint edge aren't found at all.
    ['dark brown', [74, 52, 38], 20, 16],
    ['green', [40, 78, 52], 20, 17],
    ['grey', [128, 128, 126], 20, 20],
    ['cream', [201, 190, 180], 20, 20],
  ] as Array<[string, Rgb, number, number]>)('pieces as bright as a %s table, with a light cut edge or a faint one', (_, table, lit, faint) => {
    for (const [rim, shadow, n] of [
      [1.7, 0.9, lit],
      [0.88, 0.95, faint],
    ] as const) {
      const pieces = asBright(table, rim, shadow);
      expect(kept(drawTable(pieces, { table }), pieces), `edge × ${rim}`).toBeGreaterThanOrEqual(n);
    }
  });

  it('pieces in a round patch of shade or shine as big as a coin, one alone and two that touch', () => {
    const [cx, cy] = COIN;
    for (const at of [[COIN], [[cx - 37, cy] as Point, [cx + 37, cy] as Point]])
      for (const mm of [24, 30, 36])
        for (const [deep, edge] of [
          [-0.22, 3],
          [-0.18, 10],
          [0.2, 6],
        ] as const) {
          // (A single one in the middle of a wider, darker patch isn't found without these rules either.)
          if (at.length === 1 && deep < 0 && mm > 24 && (mm > 30 || edge < 5)) continue;
          const spot = (x: number, y: number) => 1 + deep / (1 + Math.exp((Math.hypot(x - cx, y - cy) - (mm / 2) * MM) / edge));
          const pieces = [...LOOSE, ...at.map((q, i) => cutPiece(5 + 7 * i, q, 0, i ? [150, 110, 90] : DARK))];
          expect(kept(drawTable(pieces, { light: spot }), pieces), `${at.length} in a spot of ${mm} mm, ${deep}`).toBe(pieces.length);
        }
  });

  it('pale pieces in a soft photo, where no edge is dark any more', () => {
    const img = drawTable(LOOSE);
    const m = new cv.Mat(img.height, img.width, cv.CV_8UC4);
    m.data.set(img.data);
    cv.GaussianBlur(m, m, new cv.Size(0, 0), 2);
    const soft = { ...img, data: new Uint8Array(m.data) };
    m.delete();
    // (One isn't found without these rules either.)
    expect(kept(soft, LOOSE)).toBeGreaterThanOrEqual(LOOSE.length - 1);
  });

  it('pieces of another maker, with four short round knobs: nearly as round as a coin', () => {
    const pieces = PLACES.map(([cx, cy], i) => {
      const [c, s] = [Math.cos(i), Math.sin(i)];
      const t: Thing = {
        has: (x, y) => {
          const [u, v] = [Math.abs((x - cx) * c + (y - cy) * s), Math.abs((y - cy) * c - (x - cx) * s)];
          return (u <= 36 && v <= 36 && u + v <= 68) || Math.hypot(u - 39.5, v) < 11.5 || Math.hypot(u, v - 39.5) < 11.5;
        },
        box: [cx - 75, cy - 75, cx + 75, cy + 75],
        rgb: COLOURS[i % 3]!,
        rim: { px: 1.5, dark: 0.72 },
        shadow: { px: 3, dark: 0.75 },
      };
      return { ...t, o: outlineOf(cv, t) };
    });
    expect(pieces.some((p) => isRound(p.o))).toBe(false);
    expect(kept(drawTable(pieces), pieces)).toBe(pieces.length);
  });
});
