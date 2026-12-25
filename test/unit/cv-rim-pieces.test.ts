/**
 * Pieces by their rims (M10 part 9, src/cv/rimPieces.ts and rimLook in src/cv/pieceFinder.ts), on drawn tables: heaps of touching and
 * overlapping pieces, box lids, loose pieces against a built puzzle, a patterned table; and what is no piece there.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SEG } from '../../src/cv/pieceFinder';
import { rimPieces, walkRound } from '../../src/cv/rimPieces';
import { scanFreePixels } from '../../src/cv/scanFreePixels';
import { scanMarkerless } from '../../src/cv/scanMarkerless';
import { cvCounters } from '../../src/cv/scope';
import { applyH } from '../../src/geo/homography';
import { getCv, type Cv } from '../helpers/cv';
import {
  asSmall,
  cutPiece,
  DARK,
  drawTable,
  findOn,
  inOutline,
  letter,
  measure,
  piece,
  PINK,
  pushedTogether,
  rect,
  type CutPiece,
  type Point,
  type Rgb,
  type Thing,
} from '../helpers/drawnTable';

const BROWN: Rgb = [150, 110, 90];
const MIXED: Rgb[] = [DARK, BROWN, [90, 130, 80], PINK];
/** Single pieces beside a heap round (560, 560): the scale is measured from them. */
const BESIDE: Point[] = [
  [1150, 200],
  [1400, 200],
  [1150, 450],
  [1400, 450],
  [1150, 700],
  [1400, 700],
  [1150, 950],
  [1400, 950],
  [200, 1080],
  [500, 1080],
  [800, 1080],
];

type Found = { outlineImg: number[]; flags: { clump?: boolean; cut?: boolean } };

/** A piece cut round (0, 0), drawn `k` times as big somewhere else. */
function bigger(t: CutPiece, [x, y]: Point, k: number): CutPiece {
  const [x0, y0, x1, y1] = t.box;
  return {
    ...t,
    has: (u, v) => t.has((u - x) / k, (v - y) / k),
    box: [x0 * k + x, y0 * k + y, x1 * k + x, y1 * k + y],
    o: t.o.map((v, i) => v * k + (i % 2 ? y : x)),
  };
}

/** For each of these pieces: how many outlines have its middle in them, and how much of the area of the two the best of them shares. */
function fits(pieces: Found[], truth: CutPiece[], k = 1): Array<{ outlines: number; share: number }> {
  return truth.map(({ o }) => {
    const m = measure(o);
    const near = pieces.filter((p) => inOutline(p.outlineImg, m.x, m.y));
    let share = 0;
    for (const p of near) {
      let both = 0;
      let any = 0;
      for (let y = Math.round(m.y) - 70 * k; y < m.y + 70 * k; y += 3 * k)
        for (let x = Math.round(m.x) - 70 * k; x < m.x + 70 * k; x += 3 * k) {
          const [a, b] = [inOutline(o, x, y), inOutline(p.outlineImg, x, y)];
          if (a && b) both++;
          if (a || b) any++;
        }
      share = Math.max(share, both / any);
    }
    return { outlines: near.length, share };
  });
}

describe('pieces by their rims', () => {
  let cv: Cv;
  beforeAll(async () => {
    cv = await getCv();
  });
  const SEG0 = { ...SEG };
  afterEach(() => {
    Object.assign(SEG, SEG0);
  });
  const scan = (img: ReturnType<typeof drawTable>) => scanMarkerless(cv, img, { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview', table: null });
  const beside = (colours: Rgb[]) => BESIDE.map((p, i) => piece(p, colours[i % colours.length]!));

  it('touching pieces in a heap come out one by one, each with its own outline', () => {
    for (const [name, colours, seed, n] of [
      ['five of all colours', MIXED, 2, 5],
      ['twelve of all colours', MIXED, 5, 12],
      ['seven of one colour', [BROWN], 3, 7],
      ['nine of one colour', [BROWN], 4, 9],
    ] as Array<[string, Rgb[], number, number]>) {
      const heap = pushedTogether(seed, n, [560, 560], colours);
      const r = scan(drawTable([...heap, ...beside(colours)], { seed }));
      expect(r.pieces, name).toHaveLength(n + BESIDE.length);
      expect(
        r.pieces.filter((p) => p.flags.clump || p.flags.cut),
        name,
      ).toEqual([]);
      const f = fits(r.pieces, heap);
      expect(
        f.map((q) => q.outlines),
        name,
      ).toEqual(heap.map(() => 1));
      // (The outlines leave out the dark cut side, as those of single pieces do.)
      expect(Math.min(...f.map((q) => q.share)), name).toBeGreaterThan(0.75);
      expect(r.regions, name).toEqual([]);
    }
  }, 90_000);

  it('…and those that lie on each other: each that can be seen whole, and no more pieces than there are', () => {
    for (const [name, colours, seed, n] of [
      ['seven of one colour', [BROWN], 3, 7],
      ['nine of all colours', MIXED, 4, 9],
    ] as Array<[string, Rgb[], number, number]>) {
      const heap = pushedTogether(seed, n, [560, 560], colours, 14);
      const r = scan(drawTable([...heap, ...beside(colours)], { seed }));
      const top = heap.filter((p, i) => !heap.some((q, j) => j > i && p.o.some((_, k) => k % 2 === 0 && inOutline(q.o, p.o[k]!, p.o[k + 1]!))));
      expect(top.length, name).toBeGreaterThan(1);
      expect(
        fits(r.pieces, top).every((q) => q.outlines === 1 && q.share > 0.75),
        name,
      ).toBe(true);
      expect(r.pieces.length, name).toBeLessThanOrEqual(n + BESIDE.length);
      expect(r.pieces.length, name).toBeGreaterThanOrEqual(n - 1 + BESIDE.length);
    }
    // Without their rims none of the seven is found: one big thing.
    SEG.rims = false;
    const heap = pushedTogether(3, 7, [560, 560], [BROWN], 14);
    expect(scan(drawTable([...heap, ...beside([BROWN])], { seed: 3 })).pieces).toHaveLength(BESIDE.length);
  }, 90_000);

  it('pieces of a group lie on the list where the photo shows them, also when the scan settles on another scale than it started from', () => {
    // Some of these six touch so much that the group is cut by its shape, or else taken apart by the rims at the end of the scan.
    const heap = pushedTogether(16, 6, [560, 560], MIXED, 10);
    const r = scanMarkerless(cv, drawTable([...heap, ...beside(MIXED)], { seed: 16 }), {
      catalog: [],
      pitchMm: 18.6,
      zoom: 1,
      kind: 'overview',
      table: null,
      ppmHint: 4.9,
    });
    expect(r.pieces).toHaveLength(6 + BESIDE.length);
    expect(r.pieces.filter((p) => p.byRim && p.flags.split).length).toBeGreaterThan(1);
    const off = r.pieces.map((p) => {
      const m = measure(p.outlineImg);
      const q = applyH(r.imgToCatalog!, [m.x, m.y]);
      return Math.hypot(q[0] - p.centreMm[0], q[1] - p.centreMm[1]);
    });
    expect(Math.max(...off)).toBeLessThan(2);
  }, 60_000);

  it('pieces on the open table inside a built frame stay, also touching ones', () => {
    const print = (x: number, y: number): Rgb => {
      const a = Math.sin(x / 7) * Math.cos(y / 9) + Math.sin((x + y) / 13);
      return [110 + 60 * a, 95 + 45 * a, 105 - 40 * a];
    };
    const [out, hole] = [rect(420, 260, 1180, 940), rect(570, 410, 1030, 790)];
    const built: Thing = { has: (x, y) => out.has(x, y) && !hole.has(x, y), box: out.box, rgb: print, rim: { px: 2, dark: 0.7 }, shadow: { px: 3, dark: 0.7 } };
    const inside = [...pushedTogether(3, 2, [700, 530], MIXED), ...pushedTogether(5, 2, [900, 660], [BROWN, DARK])];
    const around: Point[] = [
      ...[150, 420, 690].map((y): Point => [180, y]),
      ...[150, 420, 690, 960].map((y): Point => [1430, y]),
      ...[400, 700, 1000].map((x): Point => [x, 1090]),
    ];
    const r = scan(drawTable([built, ...inside, ...around.map((p, i) => piece(p, MIXED[i % 3]!))]));
    expect(fits(r.pieces, inside).map((q) => q.outlines)).toEqual([1, 1, 1, 1]);
    expect(r.pieces.filter((p) => !p.flags.cut)).toHaveLength(4 + around.length);
    expect(r.regions.map((g) => g.kind)).toEqual(['assembled']);
  }, 60_000);

  it('a piece in the table’s colour among others is not lost', () => {
    // It has no colour of its own and a faint edge: by the rims alone it is ground.
    const pale: Rgb = [203, 191, 180];
    for (const seed of [2, 7, 11]) {
      const heap = pushedTogether(seed, 3, [560, 560], [BROWN, pale, DARK]).map((p, i) => (i === 1 ? { ...p, rim: { px: 1, dark: 0.85 } } : p));
      const seen = (rims: boolean) => {
        SEG.rims = rims;
        return fits(scan(drawTable([...heap, ...beside(MIXED)], { seed })).pieces, heap).filter((q) => q.outlines > 0).length;
      };
      const before = seen(false);
      expect(seen(true), `seed ${seed}`).toBeGreaterThanOrEqual(before);
    }
  }, 90_000);

  it('brown pieces in a brown lid that lies half on the table: all of them, and neither the lid nor its walls', () => {
    const lid: Thing = { ...rect(-20, 120, 700, 900), rgb: [168, 138, 116], rim: { px: 14, dark: 0.5 }, shadow: { px: 8, dark: 0.6 } };
    const single: Point[] = [
      [180, 260],
      [420, 240],
      [250, 700],
    ];
    const inIt = [...single.map((p, i) => cutPiece(3 + i, p, 40 * i, BROWN)), ...pushedTogether(6, 4, [480, 540], [BROWN])];
    const more: Point[] = [...BESIDE.slice(0, 8), [820, 1080]];
    const r = scan(drawTable([lid, ...inIt, ...more.map((p) => piece(p, BROWN))]));
    expect(fits(r.pieces, inIt).map((q) => q.outlines)).toEqual(inIt.map(() => 1));
    expect(r.pieces.filter((p) => !p.flags.cut)).toHaveLength(inIt.length + more.length);
  }, 60_000);

  it('white pieces in a cardboard lid, photographed from close by, with the phone’s shadow over some: all of them, and nothing of the lid (M10 part 12)', () => {
    // Twice as close as usual: a piece is 146 px wide. The cardboard has a grain, so its colours tell little.
    const W = 2400;
    const H = 1700;
    const at: Point[] = [0, 1, 2, 3].flatMap((i) => [0, 1, 2].map((j): Point => [420 + 480 * i + 40 * j, 380 + 420 * j + 30 * (i % 2)]));
    const whites = at.map((p, i) => bigger(cutPiece(11 + 3 * i, [0, 0], 35 * i, [236, 236, 232]), p, 2));
    const wall: Rgb = [150, 132, 116];
    const lid: Thing[] = [
      { ...rect(60, 40, W - 60, H - 40), rgb: wall, rim: { px: 6, dark: 0.6 } },
      {
        ...rect(160, 140, W - 160, H - 140),
        rgb: (x, y) => [190, 174, 160].map((v) => v + 9 * Math.sin(x * 1.9 + 3 * Math.sin(y * 0.7)) * Math.sin(y * 2.3)) as Rgb,
      },
    ];
    // Its edge runs across two pieces.
    const shade = (x: number, y: number) => 1 - 0.42 / (1 + Math.exp((Math.hypot(x - 1900, y - 1500) - 700) / 30));
    const img = drawTable([...lid, ...whites], { width: W, height: H, light: shade, noise: 3 });
    const { r } = scanFreePixels(cv, img, { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview', table: null });
    const whole = r.pieces.filter((p) => !p.flags.cut && !p.flags.clump);
    expect(fits(whole, whites, 2).every((q) => q.outlines === 1 && q.share > 0.8)).toBe(true);
    expect(r.pieces.filter((p) => !p.flags.cut)).toHaveLength(whites.length);
  }, 120_000);

  it('heaps of one colour without a seam, on a table with a grain, stay when many pieces lie beside them: they look like no piece, but lie free on the table', () => {
    const grain: Thing = {
      ...rect(-10, -10, 1700, 1300),
      rgb: (x, y) => [190, 174, 160].map((v) => v * (1 + 0.2 * Math.sin(x * 1.9 + 3 * Math.sin(y * 0.7)) * Math.sin(y * 2.3))) as Rgb,
    };
    const colours: Rgb[] = [DARK, [150, 60, 60], [236, 236, 232]];
    for (const seed of [2, 3]) {
      const singles = [0, 1, 2, 3, 4].flatMap((i) =>
        [0, 1, 2].map((j) => cutPiece(7 * seed + 11 + 3 * i + j, [150 + 170 * i, 180 + 200 * j], 25 * i + 40 * j + 13 * seed, colours[(i + j) % 3]!)),
      );
      const heaps = [0, 1].flatMap((k) =>
        pushedTogether(10 * seed + k, 3, [1250, 300 + 560 * k], [colours[(k + seed) % 3]!], 14).map((q) => ({ ...q, rim: { px: 1.5, dark: 0.72 } })),
      );
      const r = scan(drawTable([grain, ...singles, ...heaps], { width: 1600, height: 1200, seed, noise: 4 }));
      expect(
        fits(r.pieces, [...singles, ...heaps]).filter((q) => !q.outlines),
        `scene ${seed}`,
      ).toHaveLength(0);
    }
  }, 60_000);

  it('print in a lid is no piece', () => {
    const lid: Thing = { ...rect(200, 200, 760, 760), rgb: [232, 230, 226], rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
    const print = [letter(260, 260), letter(330, 260), letter(400, 260), { ...rect(300, 480, 380, 560), rgb: [180, 60, 90] as Rgb }];
    const r = scan(drawTable([lid, ...print, ...beside(MIXED)]));
    expect(r.pieces.filter((p) => !p.flags.cut)).toHaveLength(BESIDE.length);
  }, 60_000);

  it('two pieces that touch in a printed lid stay, although alone each could be print', () => {
    const lid: Thing = { ...rect(200, 200, 760, 760), rgb: [232, 230, 226], rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
    const pair = pushedTogether(8, 2, [470, 520], [DARK, BROWN]).map((p) => ({ ...p, rim: { px: 2, dark: 0.55 } }));
    const r = scan(drawTable([lid, letter(260, 260), letter(330, 260), ...pair, ...beside(MIXED)]));
    expect(fits(r.pieces, pair).map((q) => q.outlines)).toEqual([1, 1]);
    expect(r.pieces.filter((p) => !p.flags.cut)).toHaveLength(BESIDE.length + 2);
  }, 60_000);

  it('leaves no OpenCV memory behind', () => {
    const img = asSmall(drawTable(pushedTogether(2, 5, [560, 560], MIXED)));
    const before = cvCounters.liveScoped;
    rimPieces(cv, { img, areaAt: () => 330 * 16, mm: 0.25 });
    expect(cvCounters.liveScoped).toBe(before);
  });
});

describe('rimPieces', () => {
  const one = 330 * 16;
  const look = async (things: Thing[], more = {}) =>
    rimPieces(await getCv(), { img: asSmall(drawTable(things, { width: 1000, height: 800 })), areaAt: () => one, mm: 0.25, ...more });

  it('tells pieces built into a puzzle from the loose ones that lie against it', async () => {
    // Four by three in line, their sides together, and two others against them.
    const row = [0, 1, 2, 3].flatMap((i) =>
      [0, 1, 2].map((j): Thing => ({
        ...rect(200 + 73 * i, 200 + 73 * j, 273 + 73 * i, 273 + 73 * j),
        rgb: MIXED[(i + 2 * j) % 3]!,
        rim: { px: 1.5, dark: 0.5 },
      })),
    );
    const loose = [cutPiece(12, [330, 470], 30, BROWN), cutPiece(21, [700, 300], 10, BROWN)];
    const r = await look([...row, ...loose]);
    const at = (o: [number, number][]) => o.reduce(([a, b], [x, y]) => [a + x / o.length, b + y / o.length], [0, 0]);
    for (const q of loose) {
      const m = measure(q.o);
      expect(r.pieces.filter((p) => Math.hypot(at(p.outline)[0]! - m.x, at(p.outline)[1]! - m.y) < 12)).toHaveLength(1);
    }
    for (const p of r.pieces) {
      const [x, y] = at(p.outline) as [number, number];
      expect(x > 200 && x < 492 && y > 200 && y < 419, `${x},${y}`).toBe(false);
    }
  });

  it('takes a gap between pieces for ground, not for a piece', async () => {
    // Four pieces round an empty spot as big as one.
    const round: Array<[number, number, number]> = [
      [400, 318, 0],
      [482, 400, 90],
      [400, 482, 180],
      [318, 400, 270],
    ];
    const r = await look(round.map(([x, y, turn], i) => cutPiece(11 + i, [x, y], turn, MIXED[i]!)));
    expect(r.pieces.filter((p) => p.x0 < 400 && p.x0 + p.w > 400 && p.y0 < 400 && p.y0 + p.h > 400 && p.roi[(400 - p.y0) * p.w + 400 - p.x0])).toEqual([]);
    expect(r.ground[400 * 1000 + 400]).toBe(1);
  });

  it('measures how big a piece is from the clear ones, when that is not what was said', async () => {
    const grid = [0, 1, 2, 3].flatMap((i) =>
      [0, 1, 2].map((j) => cutPiece(11 + 3 * i + j, [160 + 220 * i, 160 + 220 * j], 25 * i + 40 * j, MIXED[(i + j) % 3]!)),
    );
    const right = await look(grid);
    expect(right.pieces).toHaveLength(12);
    expect(right.size).toBe(1);
    const small = await look(grid, { areaAt: () => 0.88 * one });
    expect(small.pieces).toHaveLength(12);
    expect(small.size * 0.88).toBeGreaterThan(0.95);
    expect(small.size * 0.88).toBeLessThan(1.1);
  });

  it('…also when it is far off, so that hardly one looks like a piece at first (M10 part 12)', async () => {
    const grid = [0, 1, 2, 3].flatMap((i) =>
      [0, 1, 2].map((j) => cutPiece(11 + 3 * i + j, [160 + 220 * i, 160 + 220 * j], 25 * i + 40 * j, MIXED[(i + j) % 3]!)),
    );
    for (const said of [0.7, 1.35]) {
      const r = await look(grid, { areaAt: () => said * one });
      expect(r.pieces, `× ${said}`).toHaveLength(12);
      expect(Math.abs(r.size * said - 1), `× ${said}`).toBeLessThan(0.12);
    }
  });

  it('scores outlines found before: a whole piece high, half a piece low', async () => {
    const p = cutPiece(12, [400, 400], 30, BROWN);
    const o: Array<[number, number]> = [];
    for (let i = 0; i < p.o.length; i += 2) o.push([p.o[i]!, p.o[i + 1]!]);
    const half = o.map(([x, y]): [number, number] => [Math.min(x, 405), y]);
    const r = await look([p], { known: [o, half] });
    expect(r.known[0]).toBeGreaterThan(0.8);
    expect(r.known[1]).toBeLessThan(0.3);
  });

  it('finds nothing on a bare table, and does not trip over a tiny picture', async () => {
    expect((await look([])).pieces).toEqual([]);
    const cv = await getCv();
    for (const [width, height] of [
      [1, 1],
      [2, 3],
      [40, 5],
    ] as const)
      expect(rimPieces(cv, { img: { width, height, rgb: new Uint8Array(width * height * 3).fill(120) }, areaAt: () => one, mm: 0.25 }).pieces).toEqual([]);
  });
});

describe('walkRound', () => {
  it('walks round a mask along its pixels’ corners, also where two pixels touch by a corner only', () => {
    expect(walkRound(Uint8Array.of(1), 1, 1)).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
    // An L of three pixels: 8 steps round it.
    expect(walkRound(Uint8Array.of(1, 0, 1, 1), 2, 2)).toHaveLength(16);
    expect(walkRound(new Uint8Array(4), 2, 2)).toEqual([]);
  });
});
