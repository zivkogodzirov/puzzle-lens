/**
 * The detailed shape of the empty spots (src/cv/holeShape.ts), on a drawn puzzle: white pieces on a cream table, no two cut
 * alike, eleven of them missing. Their picture says nothing, only their shape tells where each belongs.
 */
import { describe, expect, it } from 'vitest';
import { readAssembledGrid } from '../../src/cv/assembledGrid';
import { holeRims, pieceRim, rimScores, turnRim, RIM, RIM_SCORE, type RimPiece, type RimSpot } from '../../src/cv/holeShape';
import { addRimScores, chooseSpots } from '../../src/cv/openSpots';
import type { Placement } from '../../src/cv/placement';
import { readShape } from '../../src/cv/shapeRead';
import { rgbToLab } from '../../src/cv/tableModel';
import type { Rim, Vec2 } from '../../src/project/types';
import { getCv } from '../helpers/cv';

type Rgb = [number, number, number];
const COLS = 9;
const ROWS = 7;
/** Pixels per cell, and the gap round each piece's printed face (cells). */
const CELL = 78;
const GAP = 0.018;
const TABLE: Rgb = [237, 225, 203];
const WHITE: Rgb = [236, 238, 241];

function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** The cut: every corner a little off the even grid, every knob in its own place, of its own size and lean. */
function cutPuzzle(seed: number) {
  const random = rng(seed);
  const off = (by: number) => (random() - 0.5) * 2 * by;
  const corner = Array.from({ length: (COLS + 1) * (ROWS + 1) }, (_, n): Vec2 => {
    const [c, r] = [n % (COLS + 1), Math.floor(n / (COLS + 1))];
    return [c + (c && c < COLS ? off(0.05) : 0), r + (r && r < ROWS ? off(0.05) : 0)];
  });
  const at = (c: number, r: number) => corner[r * (COLS + 1) + c]!;
  /** From a to b with a knob to the left of the way (`way` −1) or to the right (1); 0: straight. */
  const edge = (a: Vec2, b: Vec2, way: number): Vec2[] => {
    const [mid, size, lean, neck] = [0.5 + off(0.08), 0.115 + off(0.018), off(0.05), 0.06 + off(0.012)];
    const pts: Vec2[] = [[0, 0]];
    if (way) {
      pts.push([mid - neck - 0.03, 0]);
      // The knob: a circle that stands on its neck.
      const open = Math.asin(Math.min(0.95, neck / size));
      const high = 0.05 + size * Math.cos(open);
      for (let k = 0; k <= 20; k++) {
        const t = -Math.PI / 2 - open - (k / 20) * (2 * Math.PI - 2 * open);
        const y = high + size * Math.sin(t);
        pts.push([mid + size * Math.cos(t) + lean * y, y]);
      }
      pts.push([mid + neck + 0.03, 0]);
    }
    pts.push([1, 0]);
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    return pts.map(([u, v]) => [a[0] + u * dx + v * way * dy, a[1] + u * dy - v * way * dx]);
  };
  const way = () => (random() < 0.5 ? 1 : -1);
  const across = Array.from({ length: COLS * (ROWS + 1) }, (_, n) => {
    const [c, r] = [n % COLS, Math.floor(n / COLS)];
    return edge(at(c, r), at(c + 1, r), r && r < ROWS ? way() : 0);
  });
  const down = Array.from({ length: (COLS + 1) * ROWS }, (_, n) => {
    const [c, r] = [n % (COLS + 1), Math.floor(n / (COLS + 1))];
    return edge(at(c, r), at(c, r + 1), c && c < COLS ? way() : 0);
  });
  /** A piece's outline (cells), clockwise from its top left corner. */
  const piece = (c: number, r: number): Vec2[] => {
    const back = (p: Vec2[]) => [...p].reverse();
    return [across[r * COLS + c]!, down[r * (COLS + 1) + c + 1]!, back(across[(r + 1) * COLS + c]!), back(down[r * (COLS + 1) + c]!)].flatMap((p) =>
      p.slice(0, -1),
    );
  };
  return { piece };
}

const inside = (o: Vec2[], x: number, y: number): boolean => {
  let c = false;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const [a, b] = [o[i]!, o[j]!];
    if (a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1])) c = !c;
  }
  return c;
};
const away = (o: Vec2[], x: number, y: number): number => {
  let m = Infinity;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const [ax, ay] = o[j]!;
    const [dx, dy] = [o[i]![0] - ax, o[i]![1] - ay];
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / Math.max(1e-12, dx * dx + dy * dy)));
    m = Math.min(m, Math.hypot(ax + t * dx - x, ay + t * dy - y));
  }
  return m;
};

const HOLES: Vec2[] = [
  [1, 1],
  [2, 1],
  [6, 1],
  [4, 2],
  [1, 3],
  [6, 3],
  [7, 3],
  [3, 4],
  [1, 5],
  [5, 5],
  [7, 5],
];

/** The puzzle from straight above, `margin` cells of table round it. */
function drawn(cut: ReturnType<typeof cutPuzzle>, white: Rgb, margin: number) {
  const W = Math.round((COLS + 2 * margin) * CELL);
  const H = Math.round((ROWS + 2 * margin) * CELL);
  const data = new Uint8ClampedArray(W * H * 4);
  const random = rng(5);
  for (let i = 0; i < W * H; i++) for (let c = 0; c < 4; c++) data[4 * i + c] = c < 3 ? TABLE[c]! + 2 * random() - 1 : 255;
  const gone = new Set(HOLES.map(String));
  for (let r = 0; r < ROWS; r++)
    for (let c = 0; c < COLS; c++) {
      if (gone.has(`${c},${r}`)) continue;
      const o = cut.piece(c, r);
      for (let y = Math.floor((r + margin - 0.4) * CELL); y < (r + margin + 1.4) * CELL; y++)
        for (let x = Math.floor((c + margin - 0.4) * CELL); x < (c + margin + 1.4) * CELL; x++) {
          const [u, v] = [(x + 0.5) / CELL - margin, (y + 0.5) / CELL - margin];
          if (x < 0 || y < 0 || x >= W || y >= H || !inside(o, u, v)) continue;
          // The pressed edge round the printed face is dark.
          const face = away(o, u, v) > GAP;
          for (let k = 0; k < 3; k++) data[(y * W + x) * 4 + k] = face ? white[k]! + 2 * random() - 1 : 75;
        }
    }
  return { data, W, H };
}

/** The missing pieces as a photo of them gives them: the printed face's outline in mm (`mm` per cell), lying at any angle. */
function loose(cut: ReturnType<typeof cutPuzzle>, mm: number): Array<{ rim: Rim; sides: string; turn: number }> {
  return HOLES.map(([c, r], k) => {
    const o = cut.piece(c, r).flatMap((a, i, all): Vec2[] => {
      // More points, moved inwards by the gap.
      const b = all[(i + 1) % all.length]!;
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const n = Math.max(1, Math.round(l / 0.02));
      return Array.from({ length: n }, (_, j) => [
        a[0] + (j / n) * (b[0] - a[0]) - ((b[1] - a[1]) / l) * GAP,
        a[1] + (j / n) * (b[1] - a[1]) + ((b[0] - a[0]) / l) * GAP,
      ]);
    });
    const th = 0.7 + 1.9 * k;
    const out = o.flatMap(([x, y]) => [
      mm * (Math.cos(th) * (x - c) - Math.sin(th) * (y - r)) + 100,
      mm * (Math.sin(th) * (x - c) + Math.cos(th) * (y - r)) + 100,
    ]);
    const rd = readShape(out)!;
    // Which side the shape reading took for the first: the turn that brings the piece upright.
    const [x0, y0] = rd.corners[0];
    const [x1, y1] = rd.corners[1];
    const turn = ((Math.round((th - Math.atan2(y1 - y0, x1 - x0)) / (Math.PI / 2)) % 4) + 8) % 4;
    return { rim: pieceRim(out, rd.corners)!, sides: rd.sides.map((s) => s.kind[0]).join(''), turn };
  });
}

describe('the holes of a white puzzle on a pale table', () => {
  const cut = cutPuzzle(77);
  const { data, W, H } = drawn(cut, WHITE, 0);
  const cells = [...HOLES].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const table = rgbToLab(...TABLE);
  const rims = holeRims(data, W, H, COLS, ROWS, new Map(cells.map(([c, r]) => [r * COLS + c, table])));
  const pieces = loose(cut, 18.6);
  const index = HOLES.map((h) => cells.findIndex((c) => String(c) === String(h)));

  it('each rim lies where the pieces beside the hole end; nothing is said beside another hole', () => {
    const gone = new Set(HOLES.map(String));
    cells.forEach(([c, r], j) => {
      const o = cut.piece(c, r);
      rims[j]!.forEach((p, e) => {
        const open = gone.has(`${c + [0, 1, 0, -1][e]!},${r + [-1, 0, 1, 0][e]!}`);
        expect(p.length > 0, `${c},${r} side ${e}`).toBe(!open);
        const far = Array.from({ length: p.length / 2 }, (_, i) => away(o, c + 0.5 + p[2 * i]! / RIM.unit, r + 0.5 + p[2 * i + 1]! / RIM.unit)).sort(
          (a, b) => a - b,
        );
        if (!open) expect(far[Math.floor(0.9 * far.length)]!, `${c},${r} side ${e}`).toBeLessThan(2.5 * GAP);
      });
    });
  });

  it('the pieces, all of one white, go where they belong, also from a photo whose scale is off', () => {
    for (const mm of [18.6, 17.4]) {
      const ps = loose(cut, mm);
      const placements = ps.map((): Placement => ({
        top: cells.map(([col, row]) => ({ col, row, rot: 0, score: 0, p: 0, rotScores: [0, 0, 0, 0] })),
        verdict: 'several',
      }));
      addRimScores(placements, ps, cells, { rims });
      const got = chooseSpots(
        placements.map((placement, i) => ({ id: String(i), placement })),
        cells,
      );
      HOLES.forEach((h, i) => {
        const s = got.get(String(i))!;
        expect([s.placement.top[0]!.col, s.placement.top[0]!.row], `piece ${i} at ${mm} mm`).toEqual(h);
        expect(s.placement.top[0]!.rot, `piece ${i}'s turn`).toBe(ps[i]!.turn);
      });
    }
  });

  it('speaks for the right spot and against the others; a hole with one known side, a piece without a rim: nothing', () => {
    const spots: RimSpot[] = rims.map((rim) => ({ rim }));
    const one = spots.map((s, j): RimSpot => (j === index[3] ? { rim: s.rim!.map((p, e) => (e === 1 ? p : [])) as Rim } : s));
    const ps: RimPiece[] = pieces.map((p, i) => (i === 5 ? { rim: null } : p));
    const v = rimScores(ps, one);
    expect(v[5]!.every((x) => x === null)).toBe(true);
    expect(v.every((row) => row[index[3]!] === null)).toBe(true);
    ps.forEach((_, i) => {
      if (i === 5 || i === 3) return;
      const best = v[i]!.map((x) => (x ? Math.max(...x) : -9));
      expect(best[index[i]!]!, `piece ${i}`).toBeGreaterThan(0);
      expect(best.indexOf(Math.max(...best)), `piece ${i}`).toBe(index[i]);
    });
  });

  it('with too many pieces to compare them all at every spot, the right one is among those looked at: the knobs sit there', () => {
    const { pairs } = RIM_SCORE;
    try {
      // Four spots a piece, and nothing else says which.
      RIM_SCORE.pairs = 4 * pieces.length;
      const v = rimScores(
        pieces,
        rims.map((rim) => ({ rim })),
      );
      v.forEach((row, i) => {
        expect(row.filter(Boolean)).toHaveLength(4);
        expect(row[index[i]!], `piece ${i}`).not.toBeNull();
      });
    } finally {
      RIM_SCORE.pairs = pairs;
    }
  });

  it('turned rims turn with the photo; data saved without them stays as it is', () => {
    const r = rims[0]!;
    expect(turnRim(turnRim(r, 1), 3)).toEqual(r);
    expect(turnRim(r, 1)[1]).toEqual(Array.from({ length: r[0].length }, (_, i) => (i % 2 ? r[0][i - 1]! : -r[0][i + 1]!)));
    const placement = (): Placement => ({
      top: [{ col: cells[0]![0], row: cells[0]![1], rot: 0, score: 0.1, p: 1, rotScores: [0.1, 0, 0, 0] }],
      verdict: 'several',
    });
    const a = [placement()];
    addRimScores(a, [pieces[0]!], cells, { rims: undefined });
    expect(a).toEqual([placement()]);
    addRimScores(a, [{ rim: null }], cells, { rims });
    expect(a).toEqual([placement()]);
  });
});

it('knob in or out is read on a white puzzle that differs little from its table (all read as knobs out before)', async () => {
  const cv = await getCv();
  const cut = cutPuzzle(31);
  const margin = 1.5;
  const { data, W, H } = drawn(cut, WHITE, margin);
  const px = (x: number, y: number): Vec2 => [(margin + x) * CELL, (margin + y) * CELL];
  const g = readAssembledGrid(
    cv,
    { data: new Uint8Array(data.buffer), width: W, height: H, stride: 4 * W },
    [px(0, 0), px(COLS, 0), px(COLS, ROWS), px(0, ROWS)],
    {
      pieceCount: COLS * ROWS,
      grid: { cols: COLS, rows: ROWS },
      count: { nX: COLS, nY: ROWS },
    },
  )!;
  expect([...g.gaps].sort().map(String)).toEqual([...HOLES].sort().map(String));
  expect(g.gapRims.length).toBe(g.gaps.length);
  let read = 0;
  g.gaps.forEach(([c, r], k) => {
    const o = cut.piece(c, r);
    [...g.gapSides[k]!].forEach((kind, e) => {
      if (kind === 'o') return;
      // The missing piece reaches a fifth of a cell beyond the side's middle, or not even to it.
      const [dx, dy] = [
        [0, -1],
        [1, 0],
        [0, 1],
        [-1, 0],
      ][e] as Vec2;
      const out = [-0.1, -0.05, 0, 0.05, 0.1].some((a) => inside(o, c + 0.5 + dx * 0.68 + dy * a, r + 0.5 + dy * 0.68 + dx * a));
      if (kind === '?') return;
      read++;
      expect(kind, `${c},${r} side ${e}`).toBe(out ? 't' : 'b');
    });
  });
  expect(read).toBeGreaterThan(30);
});
