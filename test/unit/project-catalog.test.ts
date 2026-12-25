/** Catalog merging (src/project/catalog.ts): rescans never add a piece twice. */
import { describe, expect, it } from 'vitest';
import { BATCH, MOVED_SHAPE_MM, planMerge, shapeDistance, shapeSignature, type FoundForCatalog } from '../../src/project/catalog';
import { piecesIn } from '../../src/project/pieceFlags';
import type { PieceRow, Rim, Vec2 } from '../../src/project/types';
import { generatePuzzle } from '../synth/index';

function found(x: number, y: number, extra: Partial<FoundForCatalog> = {}): FoundForCatalog {
  const h = 12;
  return {
    outlineMm: [x - h, y - h, x + h, y - h, x + h, y + h, x - h, y + h],
    centreMm: [x, y],
    angleDeg: 0,
    areaMm2: 400,
    sizeMm: [24, 26],
    meanLab: [50, 0, 0],
    hueHist: [1, 0, 0, 0, 0, 0, 0, 0],
    flags: {},
    ...extra,
  };
}

let n = 0;
const ctx = (pxPerMm: number, now = 1) => ({
  projectId: 'p',
  snapId: `s${now}`,
  pxPerMm,
  now,
  newId: () => `piece-${++n}`,
  thumbId: (id: string) => `p:p:thumb-${id}`,
});

function apply(existing: PieceRow[], plan: ReturnType<typeof planMerge>): PieceRow[] {
  const byId = new Map(existing.map((p) => [p.id, p]));
  for (const u of plan.updates) byId.set(u.id, u);
  for (const a of plan.added) byId.set(a.id, a);
  for (const id of plan.removed) byId.delete(id);
  return [...byId.values()];
}

describe('catalog merge', () => {
  it('first overview adds every whole piece; cut ones are skipped', () => {
    // (Nor touching ones.)
    expect(planMerge([], [found(100, 100, { flags: { clump: true, touching: 3, cut: true } })], ctx(4))).toMatchObject({ added: [], skipped: 1 });
    const plan = planMerge([], [found(100, 100), found(200, 100), found(300, 100, { flags: { cut: true } })], ctx(4));
    expect(plan.added).toHaveLength(2);
    expect(plan.skipped).toBe(1);
    expect(plan.added[0]!.outlineMm.slice(0, 2)).toEqual([-12, -12]);
  });

  it('a rescan with small position noise updates instead of duplicating', () => {
    let cat = apply([], planMerge([], [found(100, 100), found(200, 100), found(140, 160)], ctx(4, 1)));
    const plan = planMerge(cat, [found(101.5, 99), found(198.7, 101), found(141, 159)], ctx(4, 2));
    expect(plan.added).toHaveLength(0);
    expect(plan.updates).toHaveLength(3);
    cat = apply(cat, plan);
    expect(cat).toHaveLength(3);
    expect(cat.every((p) => p.seen === 2)).toBe(true);
  });

  it('a sharper close-up replaces the outline and thumbnail; a blurrier one does not', () => {
    const thumb = new Blob(['x']);
    let cat = apply([], planMerge([], [found(100, 100)], ctx(4, 1)));
    const close = planMerge(cat, [found(100.5, 100, { areaMm2: 380, thumb })], ctx(9, 2));
    expect(close.updates[0]!.bestPxPerMm).toBe(9);
    expect(close.updates[0]!.areaMm2).toBe(380);
    expect(close.thumbs).toHaveLength(1);
    cat = apply(cat, close);
    const over = planMerge(cat, [found(100.2, 100, { areaMm2: 420 })], ctx(4, 3));
    expect(over.updates[0]!.areaMm2).toBe(380);
    expect(over.updates[0]!.bestPxPerMm).toBe(9);
  });

  it('a piece scanned before its rim was kept (M10 part 12) gets the patch of the next photo that shows it whole; one that has it keeps its own', () => {
    const patch = (extra: object = {}) => ({
      blob: new Blob(['x']),
      flats: [false, false, false, false] as [boolean, boolean, boolean, boolean],
      sure: true,
      ...extra,
    });
    const rim: Rim = [
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ];
    const old = apply([], planMerge([], [found(100, 100, { patch: patch() })], ctx(4, 1)));
    const again = (cat: PieceRow[], extra: Partial<FoundForCatalog>, now = 2) => planMerge(cat, [found(100.5, 100, extra)], ctx(4, now));
    const plan = again(old, { patch: patch({ rim }) });
    expect(plan.updates[0]!.patch).toMatchObject({ rim, ts: 2, blobId: old[0]!.patch!.blobId });
    expect(plan.patches).toHaveLength(1);
    expect(plan.updates[0]!.outlineMm).toEqual(old[0]!.outlineMm);
    // Not from a part of it, nor from a photo that has none either.
    expect(again(old, { patch: patch({ rim }), flags: { part: true } }).updates[0]!.patch).toEqual(old[0]!.patch);
    expect(again(old, { patch: patch() }).updates[0]!.patch).toEqual(old[0]!.patch);
    const has = apply(old, plan);
    expect(again(has, { patch: patch({ rim }) }, 3).updates[0]!.patch!.ts).toBe(2);
  });

  it('two pieces close together each keep their own match', () => {
    const cat = apply([], planMerge([], [found(100, 100), found(124, 100)], ctx(4, 1)));
    const plan = planMerge(cat, [found(125, 100), found(99, 100)], ctx(4, 2));
    expect(plan.added).toHaveLength(0);
    const ids = new Set(plan.updates.map((u) => u.id));
    expect(ids.size).toBe(2);
  });

  it('a new piece next to known ones is added', () => {
    const cat = apply([], planMerge([], [found(100, 100)], ctx(4, 1)));
    const plan = planMerge(cat, [found(100, 100), found(160, 100)], ctx(4, 2));
    expect(plan.added).toHaveLength(1);
    expect(plan.updates).toHaveLength(1);
  });
});

describe('moved pieces (owner report 2026-11-08: a piece moved a little counted as new)', () => {
  // Real piece shapes from the generator, all the same brown (like the owner's 26 pieces).
  const puzzle = generatePuzzle({ cols: 6, rows: 4, cellMm: [17.8, 19.4], seed: 21 });
  let rnd = 7;
  const jitter = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5) * 0.5;
  /** Piece k's outline turned by `deg` and centred at (x, y), with ±0.25 mm noise, as the reader reports it. */
  function placed(k: number, x: number, y: number, deg = 0, extra: Partial<FoundForCatalog> = {}): FoundForCatalog {
    const o = puzzle.pieces[k]!.outlineMm;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < o.length; i += 2) ((cx += o[i]!), (cy += o[i + 1]!));
    cx /= o.length / 2;
    cy /= o.length / 2;
    const c = Math.cos((deg * Math.PI) / 180);
    const s = Math.sin((deg * Math.PI) / 180);
    const out: number[] = [];
    let a = 0;
    for (let i = 0; i < o.length; i += 2) {
      const u = o[i]! - cx;
      const v = o[i + 1]! - cy;
      out.push(x + c * u - s * v + jitter(), y + s * u + c * v + jitter());
    }
    for (let i = 0; i < out.length; i += 2) {
      const j = (i + 2) % out.length;
      a += out[i]! * out[j + 1]! - out[j]! * out[i + 1]!;
    }
    return {
      outlineMm: out,
      centreMm: [x, y],
      angleDeg: deg,
      areaMm2: Math.abs(a / 2),
      sizeMm: [22, 24],
      meanLab: [35, 12, 10],
      hueHist: [1, 0, 0, 0, 0, 0, 0, 0],
      flags: {},
      ...extra,
    };
  }
  const grid = (k: number): [number, number] => [40 + (k % 6) * 45, 40 + Math.floor(k / 6) * 45];
  const view: Vec2[] = [
    [0, 0],
    [300, 0],
    [300, 220],
    [0, 220],
  ];
  const first = () =>
    apply(
      [],
      planMerge(
        [],
        puzzle.pieces.map((_, k) => placed(k, ...grid(k))),
        { ...ctx(4, 1), view },
      ),
    );

  it('pieces moved 15–40 mm and turned are recognised, not added again', () => {
    const cat = first();
    expect(cat).toHaveLength(24);
    const moves: Record<number, [number, number, number]> = { 3: [25, 15, 40], 10: [-30, 20, 95], 17: [12, -14, 180] };
    const again = puzzle.pieces.map((_, k) => {
      const [x, y] = grid(k);
      const m = moves[k];
      return m ? placed(k, x + m[0], y + m[1], m[2]) : placed(k, x, y);
    });
    const plan = planMerge(cat, again, { ...ctx(4, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.moved).toBe(3);
    expect(plan.missing).toBe(0);
    const next = apply(cat, plan);
    expect(next.filter((p) => p.status === 'table')).toHaveLength(24);
    const p3 = next.find((p) => p.id === cat.find((q) => Math.hypot(q.table.x - grid(3)[0], q.table.y - grid(3)[1]) < 1)!.id)!;
    expect(p3.table.x).toBeCloseTo(grid(3)[0] + 25, 5);
  });

  it('pieces taken away are marked missing; put back at the same spot they return', () => {
    const cat = first();
    const kept = puzzle.pieces.map((_, k) => k).filter((k) => k !== 5 && k !== 12);
    const plan = planMerge(
      cat,
      kept.map((k) => placed(k, ...grid(k))),
      { ...ctx(4, 2), view },
    );
    expect(plan.missing).toBe(2);
    expect(plan.added).toHaveLength(0);
    const after = apply(cat, plan);
    expect(after.filter((p) => p.status === 'missing')).toHaveLength(2);
    const back = planMerge(
      after,
      [...kept, 5].map((k) => placed(k, ...grid(k))),
      { ...ctx(4, 3), view },
    );
    expect(back.added).toHaveLength(0);
    expect(apply(after, back).filter((p) => p.status === 'table')).toHaveLength(23);
  });

  it('a piece taken away and later put down elsewhere is recognised from the missing ones', () => {
    const cat = first();
    const without = planMerge(
      cat,
      puzzle.pieces
        .map((_, k) => k)
        .filter((k) => k !== 8)
        .map((k) => placed(k, ...grid(k))),
      { ...ctx(4, 2), view },
    );
    const after = apply(cat, without);
    const plan = planMerge(
      after,
      [
        ...puzzle.pieces
          .map((_, k) => k)
          .filter((k) => k !== 8)
          .map((k) => placed(k, ...grid(k))),
        placed(8, 285, 205, 70),
      ],
      {
        ...ctx(4, 3),
        view: [
          [0, 0],
          [400, 0],
          [400, 300],
          [0, 300],
        ],
      },
    );
    expect(plan.added).toHaveLength(0);
    expect(plan.moved).toBe(1);
  });

  it('spots outside the photo, or covered by a clump, are left alone', () => {
    const cat = first();
    // A close-up of the left half only; piece 0's spot has a clump over it.
    const half: Vec2[] = [
      [0, 0],
      [150, 0],
      [150, 220],
      [0, 220],
    ];
    const seen = puzzle.pieces.map((_, k) => k).filter((k) => grid(k)[0] <= 130 && k !== 0);
    const plan = planMerge(
      cat,
      [...seen.map((k) => placed(k, ...grid(k))), placed(0, grid(0)[0] + 3, grid(0)[1], 0, { flags: { clump: true }, areaMm2: 900 })],
      { ...ctx(4, 2), view: half },
    );
    expect(plan.missing).toBe(0);
  });

  it('a blurrier photo never marks a piece missing, nor any photo one with a doubtful outline (it may just have been missed)', () => {
    const cat = apply(
      [],
      planMerge(
        [],
        puzzle.pieces.map((_, k) => placed(k, ...grid(k), 0, k === 2 ? { flags: { weak: true } } : {})),
        { ...ctx(9, 1), view },
      ),
    );
    const blurrier = planMerge(cat, [placed(0, ...grid(0))], { ...ctx(4, 2), view });
    expect(blurrier.missing).toBe(0);
    const sharp = planMerge(
      cat,
      puzzle.pieces
        .map((_, k) => k)
        .filter((k) => k !== 2 && k !== 3)
        .map((k) => placed(k, ...grid(k))),
      { ...ctx(9, 2), view },
    );
    expect(sharp.missing).toBe(1);
  });

  it('a piece whose spot is seen empty is gone, whatever its colour and however blurry the photo', () => {
    const cat = apply(
      [],
      planMerge(
        [],
        puzzle.pieces.map((_, k) => placed(k, ...grid(k), 0, k === 3 ? { flags: { pale: true, checked: true } } : { flags: { checked: true } })),
        { ...ctx(9, 1), view },
      ),
    );
    const at = (k: number) => cat.find((p) => Math.hypot(p.table.x - grid(k)[0], p.table.y - grid(k)[1]) < 1)!.id;
    // The pale 3 and the dark 4 and 5 are not found.
    const seen = puzzle.pieces.flatMap((_, k) => ([3, 4, 5].includes(k) ? [] : [placed(k, ...grid(k), 0, { flags: { checked: true } })]));
    const missing = (gone?: string[]) =>
      planMerge(cat, seen, { ...ctx(4, 2), view, gone })
        .updates.filter((u) => u.status === 'missing')
        .map((u) => u.id)
        .sort();
    expect(missing([at(3), at(4)])).toEqual([at(3), at(4)].sort());
    expect(missing([at(5)])).toEqual([at(5)]);
    expect(missing()).toEqual([]);
  });

  it.each<[string, PieceRow['flags']]>([
    ['a pale piece', { pale: true }],
    ['one with a "?"', { weak: true }],
    ['a pale one with a "?"', { pale: true, weak: true }],
  ])('%s not found is missing only when its spot is seen empty', (_, flags) => {
    const pale = (k: number) => k === 2 || k === 3;
    const cat = apply(
      [],
      planMerge(
        [],
        puzzle.pieces.map((_, k) => placed(k, ...grid(k), 0, pale(k) ? { flags } : {})),
        { ...ctx(4, 1), view },
      ),
    );
    const at = (k: number) => cat.find((p) => Math.hypot(p.table.x - grid(k)[0], p.table.y - grid(k)[1]) < 1)!;
    // Neither of the two is found, nor the dark piece 4.
    const seen = puzzle.pieces
      .map((_, k) => k)
      .filter((k) => !pale(k) && k !== 4)
      .map((k) => placed(k, ...grid(k)));
    const missing = (gone?: string[] | null) =>
      planMerge(cat, seen, { ...ctx(4, 2), view, gone })
        .updates.filter((u) => u.status === 'missing')
        .map((u) => u.id);
    expect(missing([at(3).id]).sort()).toEqual([at(3).id, at(4).id].sort());
    expect(missing([])).toEqual([at(4).id]);
    expect(missing()).toEqual([at(4).id]);
    // Seen at its spot, it is there, whatever is said about the spot.
    const both = planMerge(cat, [...seen, placed(3, ...grid(3), 0, { flags: { pale: true } })], { ...ctx(4, 2), view, gone: [at(3).id] });
    expect(both.missing).toBe(1);
    // Lying elsewhere now, it moved.
    const moved = planMerge(cat, [...seen, placed(3, 285, 205, 50, { flags: { pale: true } })], { ...ctx(4, 2), view, gone: [at(3).id] });
    expect(moved.moved).toBe(1);
    expect(moved.added).toHaveLength(0);
    expect(moved.updates.find((u) => u.id === at(3).id)).toMatchObject({ status: 'table', table: { x: 285, y: 205 } });
  });

  it('a moved piece has this photo’s outline, and all that was read with it: size, colour, sharpness, "?" or none', () => {
    for (const [before, now] of [
      [{ weak: true }, { checked: true }],
      [
        { pale: true, weak: true, checked: true },
        { pale: true, checked: true },
      ],
      [{ checked: true }, { weak: true, checked: true }],
    ]) {
      const cat = apply(
        [],
        planMerge(
          [],
          puzzle.pieces.map((_, k) => placed(k, ...grid(k), 0, k === 3 ? { flags: before } : {})),
          { ...ctx(4.5, 1), view },
        ),
      );
      const there = placed(3, 285, 205, 50, { flags: now, sizeMm: [23, 25], meanLab: [37, 11, 9], hueHist: [0, 1, 0, 0, 0, 0, 0, 0] });
      const plan = planMerge(
        cat,
        puzzle.pieces.map((_, k) => (k === 3 ? there : placed(k, ...grid(k)))),
        { ...ctx(4, 2), view },
      );
      expect(plan.moved).toBe(1);
      const row = plan.updates.find((u) => u.table.x === 285)!;
      expect(row.flags).toEqual(now);
      expect(row.outlineMm[0]).toBeCloseTo(there.outlineMm[0]! - 285, 9);
      expect(row).toMatchObject({ areaMm2: there.areaMm2, sizeMm: [23, 25], colour: { meanLab: [37, 11, 9], hueHist: there.hueHist }, bestPxPerMm: 4 });
    }
  });

  it('without the photo view, nothing is marked missing (old behaviour)', () => {
    const cat = first();
    const plan = planMerge(cat, [placed(3, 300, 300)], ctx(4, 2));
    expect(plan.missing).toBe(0);
    expect(plan.moved).toBe(0);
    expect(plan.added).toHaveLength(1);
  });

  it('two identical-looking pieces gone: no guessing, the piece is added as new', () => {
    // Pieces 30 and 31: the same shape twice (a lookalike pair).
    const twin = (x: number, y: number) => placed(7, x, y);
    const cat = apply([], planMerge([], [twin(50, 50), twin(120, 50), placed(1, 200, 50)], { ...ctx(4, 1), view }));
    const plan = planMerge(cat, [placed(1, 200, 50), twin(80, 150)], { ...ctx(4, 2), view });
    expect(plan.moved).toBe(0);
    expect(plan.added).toHaveLength(1);
    expect(plan.missing).toBe(2);
  });

  it('shape distance: a piece and its turned self are close; most other pieces are not (some look alike)', () => {
    for (const k of [2, 4, 9, 15]) {
      const a = shapeSignature(placed(k, 0, 0, 0).outlineMm);
      expect(shapeDistance(a, shapeSignature(placed(k, 0, 0, 133).outlineMm))).toBeLessThan(MOVED_SHAPE_MM);
      const others = puzzle.pieces
        .map((_, q) => q)
        .filter((q) => q !== k)
        .map((q) => shapeDistance(a, shapeSignature(placed(q, 0, 0, 0).outlineMm)))
        .sort((x, y) => x - y);
      expect(others[others.length >> 1]!).toBeGreaterThan(MOVED_SHAPE_MM);
    }
  });
});

describe('re-identification (M5 part 3)', () => {
  /** A fingerprint: 4 × 4 colour cells + 8 × 8 brightness pattern, from a seed (different seeds = different pictures). */
  const fp = (seed: number): number[] => {
    let a = (seed * 2654435761) >>> 0;
    const r = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
    };
    return [...Array.from({ length: 48 }, () => Math.round(r() * 300) / 10), ...Array.from({ length: 64 }, () => Math.round(r() * 20) / 10)];
  };
  const withFp = (x: number, y: number, seed: number, extra: Partial<FoundForCatalog> = {}) =>
    found(x, y, { ...extra, patch: { blob: new Blob([]), flats: [false, false, false, false], sure: true, fp: fp(seed) } });
  const view: Vec2[] = [
    [0, 0],
    [400, 0],
    [400, 300],
    [0, 300],
  ];

  it('a piece found only partly (a pale edge missed) at its spot is that piece, not a new one', () => {
    const cat = apply([], planMerge([], [found(100, 100)], ctx(4, 1)));
    // Only the left half found: 50 % of the area, overlapping the known outline.
    const half = found(94, 100, { outlineMm: [82, 88, 106, 88, 106, 112, 82, 112], areaMm2: 200, sizeMm: [24, 24], flags: { weak: true } });
    const plan = planMerge(cat, [half], { ...ctx(4, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.updates[0]!.id).toBe(cat[0]!.id);
    // A part never replaces the whole outline.
    expect(plan.updates[0]!.areaMm2).toBe(400);
    expect(plan.updates[0]!.flags.weak).toBeFalsy();
  });

  // M10 part 5. `checked`: the scan judged the outline, and "?" (weak) means that it is wrong. Without it, "?" only means a pale piece.
  const RIGHT = { checked: true };
  const WRONG = { checked: true, weak: true };
  const OLD_PALE = { weak: true, glare: true };
  /** An outline that reaches `left` mm to the left of (100, 100): 12 is the whole piece, less misses a part, more takes something in. */
  const reaching = (left: number, flags: PieceRow['flags']) =>
    found(100 + (12 - left) / 2, 100, { outlineMm: [100 - left, 88, 112, 88, 112, 112, 100 - left, 112], areaMm2: 24 * (12 + left), flags });
  /** The row of a piece known with one outline, after a photo that shows it with another. */
  const afterwards = (known: FoundForCatalog, knownAt: number, seen: FoundForCatalog, at: number): PieceRow => {
    const cat = apply([], planMerge([], [known], ctx(knownAt, 1)));
    const plan = planMerge(cat, [seen], { ...ctx(at, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.updates).toHaveLength(1);
    return plan.updates[0]!;
  };

  it('a right outline takes the place of a wrong one, whatever their sizes and the sharpness', () => {
    // A half missing, a knob missing, a scratch taken in, and as much as half a piece more.
    for (const left of [1, 9, 15, 24]) {
      const row = afterwards(reaching(left, WRONG), 9, reaching(12, RIGHT), 4);
      expect(row, `${left}`).toMatchObject({ areaMm2: 576, bestPxPerMm: 4, table: { x: 100 } });
      expect(row.flags).toEqual(RIGHT);
    }
    // Something much smaller than a piece.
    expect(afterwards(reaching(-4, { weak: true, part: true }), 9, reaching(12, RIGHT), 4).flags).toEqual(RIGHT);
  });

  it('a wrong one never takes the place of a right one, nor of one that nobody checked, however sharp the photo', () => {
    for (const known of [RIGHT, { pale: true, checked: true }, {}, OLD_PALE])
      for (const left of [9, 15]) {
        const row = afterwards(reaching(12, known), 4, reaching(left, WRONG), 12);
        expect(row).toMatchObject({ areaMm2: 576, bestPxPerMm: 4 });
        expect(row.flags).toEqual(known);
      }
    // Of two wrong ones, the sharper.
    expect(afterwards(reaching(10, WRONG), 4, reaching(9, WRONG), 12)).toMatchObject({ areaMm2: 504, bestPxPerMm: 12, flags: WRONG });
    expect(afterwards(reaching(10, WRONG), 4, reaching(9, WRONG), 4)).toMatchObject({ areaMm2: 528, bestPxPerMm: 4, flags: WRONG });
  });

  it('a right one takes the place of one that nobody checked, but not from a much blurrier photo', () => {
    for (const known of [OLD_PALE, {}]) {
      for (const at of [7, 8, 12]) {
        expect(afterwards(reaching(12, known), 8, reaching(10, RIGHT), at)).toMatchObject({ areaMm2: 528, bestPxPerMm: at, flags: RIGHT });
        // Also of one that was as much as half a piece too big.
        expect(afterwards(reaching(24, known), 8, reaching(12, RIGHT), at)).toMatchObject({ areaMm2: 576, bestPxPerMm: at, flags: RIGHT });
      }
      expect(afterwards(reaching(24, known), 8, reaching(12, RIGHT), 4)).toMatchObject({ areaMm2: 864, bestPxPerMm: 8, flags: known });
      // Further away, outlines are often a little too small. Where they agree, the known one is right as well …
      const same = afterwards(reaching(12, known), 8, reaching(11, { pale: true, checked: true }), 4);
      expect(same).toMatchObject({ areaMm2: 576, bestPxPerMm: 8, table: { x: 100.5 } });
      expect(same.flags).toEqual({ ...(known === OLD_PALE ? { glare: true } : {}), pale: true, checked: true });
      // … and where they don't, nothing is known.
      const other = afterwards(reaching(12, known), 8, reaching(7, RIGHT), 4);
      expect(other).toMatchObject({ areaMm2: 576, bestPxPerMm: 8 });
      expect(other.flags).toEqual(known);
    }
    // An outline cut from touching pieces isn't the piece's own.
    for (const known of [OLD_PALE, {}, WRONG])
      expect(afterwards(reaching(12, known), 8, reaching(10, { split: true, checked: true }), 8)).toMatchObject({ areaMm2: 576, bestPxPerMm: 8, flags: known });
    // The pale one had been found only partly.
    expect(afterwards(reaching(6, OLD_PALE), 8, reaching(12, RIGHT), 4)).toMatchObject({ areaMm2: 576, bestPxPerMm: 4, flags: RIGHT });
    // One that nobody checked (on a rough table) only as before: from a sharper photo, or when it is fuller than one with a "?".
    for (const known of [OLD_PALE, {}, RIGHT])
      for (const at of [4, 8]) expect(afterwards(reaching(12, known), 8, reaching(11, {}), at)).toMatchObject({ areaMm2: 576, bestPxPerMm: 8, flags: known });
    expect(afterwards(reaching(12, {}), 8, reaching(11, {}), 12)).toMatchObject({ areaMm2: 552, bestPxPerMm: 12 });
    expect(afterwards(reaching(15, WRONG), 8, reaching(12, {}), 8)).toMatchObject({ areaMm2: 648, bestPxPerMm: 8, flags: WRONG });
    expect(afterwards(reaching(9, WRONG), 8, reaching(12, {}), 4)).toMatchObject({ areaMm2: 576, bestPxPerMm: 4, flags: {} });
  });

  it('a right one gives way to a sharper one that nobody checked only where the two agree', () => {
    for (const known of [RIGHT, { pale: true, checked: true }]) {
      expect(afterwards(reaching(12, known), 5, reaching(7, {}), 10)).toMatchObject({ areaMm2: 576, bestPxPerMm: 5, flags: known });
      expect(afterwards(reaching(12, known), 5, reaching(11, {}), 10)).toMatchObject({ areaMm2: 552, bestPxPerMm: 10, flags: {} });
    }
  });

  it('a wrong one cut from touching pieces does not give way to something much smaller than a piece', () => {
    const known = { split: true, ...WRONG };
    expect(afterwards(reaching(12, known), 8, reaching(-4, { weak: true, part: true }), 12)).toMatchObject({ areaMm2: 576, bestPxPerMm: 8, flags: known });
  });

  it('two pieces cut apart in one photo and read as one piece in the next are still two (M10 part 6)', () => {
    const others = [found(200, 100), found(240, 100), found(280, 100)];
    const cat = apply([], planMerge([], [found(100, 100, { flags: { split: true } }), found(124, 100, { flags: { split: true } }), ...others], ctx(5, 1)));
    /** Where rows lie, and how big they are, after a photo that reads what lies from x0 to x1 as one piece, without a word about touching. */
    const read = (x0: number, x1: number) => {
      const it = found((x0 + x1) / 2, 100, { outlineMm: [x0, 88, x1, 88, x1, 112, x0, 112], areaMm2: (x1 - x0) * 24, sizeMm: [x1 - x0, 24] });
      const all = apply(cat, planMerge(cat, [it, ...others], { ...ctx(5, 2), view, gone: [] }));
      return all.filter((p) => p.table.x < 200).map((p) => [p.table.x, p.areaMm2]);
    };
    expect(read(88, 136)).toEqual([
      [100, 400],
      [124, 400],
    ]);
    // One piece that had been cut in two: its parts are one row then, with the whole outline.
    expect(read(94, 126)).toEqual([[110, 768]]);
  });

  it('two pieces cut apart in one photo and read as one group in the next stay where they are', () => {
    const cat = apply([], planMerge([], [found(100, 100, { flags: { split: true } }), found(124, 100, { flags: { split: true } })], ctx(4, 1)));
    const group = found(112, 100, { outlineMm: [88, 88, 136, 88, 136, 112, 88, 112], areaMm2: 800, sizeMm: [48, 24], flags: { clump: true } });
    const plan = planMerge(cat, [group], { ...ctx(4, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.moved + plan.missing).toBe(0);
    expect(plan.updates.map((u) => [u.id, u.status, u.table.x, u.table.lastSeen])).toEqual(cat.map((c) => [c.id, 'table', c.table.x, 2]));
  });

  it('a piece whose spot is seen empty is gone, also when a neighbour or a group of touching pieces lies near it', () => {
    const neighbour = found(120, 100);
    const group = found(126, 100, { outlineMm: [114, 64, 138, 64, 138, 136, 114, 136], areaMm2: 1200, sizeMm: [72, 24], flags: { clump: true } });
    for (const near of [neighbour, group])
      for (const flags of [{}, RIGHT, { pale: true, checked: true }, WRONG, OLD_PALE] as Array<PieceRow['flags']>) {
        const cat = apply([], planMerge([], [found(100, 100, { flags }), near], ctx(4, 1)));
        const id = cat[0]!.id;
        // Nothing found there, but it could be what lies near it: still there …
        expect(planMerge(cat, [near], { ...ctx(4, 2), view, gone: [] }).missing).toBe(0);
        // (With printed markers no photo tells what is empty: there touching pieces only hide what they lie on.)
        expect(planMerge(cat, [near], { ...ctx(4, 2), view }).missing).toBe(near === group && !flags.weak && !flags.pale ? 1 : 0);
        // … unless the photo shows bare table on the spot.
        const plan = planMerge(cat, [near], { ...ctx(4, 2), view, gone: [id] });
        expect(plan.missing).toBe(1);
        expect(plan.updates.find((u) => u.id === id)!.status).toBe('missing');
      }
  });

  // Touching pieces (M10 part 5): a group's row stands for the pieces in its spot that have no row of their own.
  const S = 24;
  /** A box from x0 to x1, as high as a piece unless told: a piece, or touching ones side by side. */
  const box = (x0: number, x1: number, flags: PieceRow['flags'], y0 = 88, y1 = y0 + S) =>
    found((x0 + x1) / 2, (y0 + y1) / 2, {
      outlineMm: [x0, y0, x1, y0, x1, y1, x0, y1],
      areaMm2: (x1 - x0) * (y1 - y0),
      sizeMm: [Math.max(y1 - y0, x1 - x0), Math.min(y1 - y0, x1 - x0)],
      flags,
    });
  const RIGHT_ONE = { checked: true };
  const DOUBTED = { weak: true, checked: true };
  const one = (x0: number, flags: PieceRow['flags'] = RIGHT_ONE, y0 = 88) => box(x0, x0 + S, flags, y0);
  const some = (touching: number, x0: number, x1 = x0 + touching * S, y0 = 88) => box(x0, x1, { clump: true, touching }, y0);
  /** A close-up that shows only what lies right of x = 100. */
  const rightPart: Vec2[] = [
    [100, 0],
    [400, 0],
    [400, 300],
    [100, 300],
  ];
  const first = (...seen: FoundForCatalog[]) => apply([], planMerge([], seen, ctx(5, 1)));
  const next = (cat: PieceRow[], seen: FoundForCatalog[], more: object = {}, px = 5) => planMerge(cat, seen, { ...ctx(px, 2), view, gone: [], ...more });
  /** The rows on the table: where, and for how many pieces a group stands (a single piece: 1). */
  const rows = (cat: PieceRow[]) =>
    cat
      .filter((p) => p.status === 'table')
      .map((p) => [p.table.x, p.flags.clump ? `group of ${p.flags.touching}` : 1])
      .sort((p, q) => Number(p[0]) - Number(q[0]));
  const after = (cat: PieceRow[], seen: FoundForCatalog[], more: object = {}, px = 5) => rows(apply(cat, next(cat, seen, more, px)));

  it('what lies beside a spot may be the known piece when it has a "?" or is cut off by the photo’s edge, not when it is a clear single piece', () => {
    const cat = first(one(88));
    for (const gone of [[], null])
      for (const [flags, missing] of [
        [DOUBTED, 0],
        [{ cut: true }, 0],
        [RIGHT_ONE, 1],
      ] as Array<[PieceRow['flags'], number]>)
        expect(next(cat, [box(102, 142, flags)], { gone }).missing).toBe(missing);
  });

  it('the rows add up to the pieces on the table, however touching ones are read together (M10 part 5)', () => {
    type Photo = [seen: FoundForCatalog[], emptyAt?: number[] | null];
    /** After each photo: the pieces the list stands for, its single ones, and those called missing. `emptyAt`: middles seen empty (null: not told). */
    const held = (photos: Photo[]) => {
      let cat: PieceRow[] = [];
      return photos.map(([seen, emptyAt = []], i) => {
        const gone = emptyAt?.map((x) => cat.find((p) => Math.abs(p.table.x - x) < 0.01)!.id) ?? null;
        cat = apply(cat, planMerge(cat, seen, { ...ctx(5, i + 1), view, gone }));
        const here = cat.filter((p) => p.status === 'table');
        return [here.reduce((sum, p) => sum + piecesIn(p.flags), 0), here.filter((p) => !p.flags.clump).length, cat.length - here.length].join(' ');
      });
    };
    const cases: Array<[what: string, photos: Photo[], expected: string[]]> = [
      [
        'three are pushed apart a little: the middle one still lies where the group was',
        [[[some(3, 88)]], [[one(82), one(112), one(142)]], [[one(82), one(112), one(142)]]],
        ['3 0 0', '3 3 0', '3 3 0'],
      ],
      [
        'one of a pair is pushed off, the other one touches a known piece',
        [[[some(2, 88), one(142)]], [[one(82), some(2, 118)]], [[one(82), some(2, 118)]]],
        ['3 1 0', '3 2 0', '3 2 0'],
      ],
      [
        'nothing is moved, only the gaps are read differently',
        [[[some(2, 88), one(137)]], [[one(88), some(2, 113)]], [[some(2, 88), one(137)]], [[one(88), one(112.5), one(137)]]],
        ['3 1 0', '3 2 0', '3 2 0', '3 3 0'],
      ],
      ['one of four gets a gap, the others are read together with a known piece', [[[some(4, 88), one(187)]], [[one(84), some(4, 115)]]], ['5 1 0', '5 2 0']],
      [
        'a group and the known piece beside it are read as one spot, then apart again',
        [[[some(4, 88), one(185)]], [[some(5, 88, 209)]], [[some(5, 88, 209)]], [[some(4, 88), one(185)]]],
        ['5 1 0', '5 1 0', '5 1 0', '5 1 0'],
      ],
      [
        'one of four is pushed off a little, and once more',
        [[[some(4, 88)]], [[one(78), some(3, 112)]], [[one(74), some(3, 112)]]],
        ['4 0 0', '4 1 0', '4 1 0'],
      ],
      ['one of three is outlined with a "?", the others touch', [[[some(3, 88)]], [[one(82, DOUBTED), some(2, 112)]]], ['3 0 0', '3 1 0']],
      ['two groups are pushed together', [[[some(2, 88), some(2, 140)]], [[some(4, 90)]], [[some(2, 88), some(2, 140)]]], ['4 0 0', '4 0 0', '4 0 0']],
      [
        'a known piece is pushed against another one: not where it was, until it is seen alone',
        [[[one(88), one(126)]], [[some(2, 88)], [138]], [[some(2, 88)]], [[one(88), one(114)]]],
        ['2 2 0', '2 1 1', '2 1 1', '2 2 0'],
      ],
      ['the same when its spot is not told empty', [[[one(88), one(126)]], [[some(2, 88)]], [[one(88), one(114)]]], ['2 2 0', '2 2 0', '2 2 0']],
      ['a known piece is pushed against a group', [[[some(4, 88), one(214)]], [[some(5, 88)], [226]], [[some(5, 88)]]], ['5 1 0', '5 0 1', '5 0 1']],
      [
        'with printed markers no photo tells that a spot is empty',
        [
          [[some(2, 88), one(148)], null],
          [[some(3, 88)], null],
          [[some(3, 88)], null],
        ],
        ['3 1 0', '3 1 0', '3 1 0'],
      ],
      [
        'the same, with a known piece that lay beside the group',
        [
          [[some(4, 88), one(124, RIGHT_ONE, 116)], null],
          [[some(5, 88)], null],
        ],
        ['5 1 0', '5 0 1'],
      ],
      [
        'the same, a group is taken away',
        [
          [[some(2, 88), one(300)], null],
          [[one(300)], null],
        ],
        ['3 1 0', '1 1 0'],
      ],
      ['one with a "?" is left of a group, the rest of its spot is empty', [[[some(4, 88)]], [[one(88, DOUBTED)], [136]]], ['4 0 0', '1 1 0']],
      ['a new piece is put beside a known one', [[[one(88)]], [[some(2, 88)]], [[one(88), one(118)]]], ['1 1 0', '2 1 0', '2 2 0']],
      ['one is taken off a pair, the other one stays', [[[some(2, 88)]], [[one(112)]]], ['2 0 0', '1 1 0']],
    ];
    for (const [what, photos, expected] of cases) expect(held(photos), what).toEqual(expected);
  });

  it('a spot holds more than the known pieces in it only when there is room for one more (M10 part 5)', () => {
    const known = first(one(88), one(112), one(300));
    // Two rows of three, 2 mm apart.
    const six = first(...[88, 114].flatMap((y) => [88, 114, 140].map((x) => one(x, RIGHT_ONE, y))), one(300));
    const sixteen = first(...[88, 117, 146, 175].flatMap((y) => [88, 117, 146, 175].map((x) => one(x, RIGHT_ONE, y))), one(300));
    const cases: Array<[what: string, cat: PieceRow[], seen: FoundForCatalog, expected: unknown[]]> = [
      ['both known', known, some(2, 88), []],
      ['both known, and three by its size', known, some(3, 88, 136), []],
      ['a third one, and two by its size', known, some(2, 88, 160), ['group of 1']],
      ['a third one, and four by its size', known, some(4, 88, 160), ['group of 1']],
      ['two more, and nine by its size', known, some(9, 88, 184), ['group of 2']],
      ['a third of a piece more', known, some(3, 88, 144), []],
      [
        'six known ones in a loose outline: the gaps and the rim are as big as a piece and a half, but none has room there',
        six,
        box(86, 166, { clump: true, touching: 7 }, 86, 140),
        [],
      ],
      ['the same with two more beside them', six, box(86, 192, { clump: true, touching: 8 }, 86, 140), ['group of 2']],
      ['sixteen known ones, 5 mm apart: the gaps are as big as five pieces', sixteen, box(88, 199, { clump: true, touching: 21 }, 88, 199), []],
      ['a loose outline, on one side a third of a piece looser', known, box(85.5, 143, { clump: true, touching: 3 }, 85.5, 114.5), []],
      ['four tenths looser', known, box(85.5, 144, { clump: true, touching: 3 }, 85.5, 114.5), ['group of 1']],
      ['a third one between them, one of the two moved by half a piece', first(one(88), one(124), one(300)), some(3, 88), ['group of 1']],
      ['both moved a little: as much lies beside their outlines as a piece covers', known, some(2, 98, 146, 96), []],
      ['the same and four tenths of a piece', known, some(2, 94, 151.6, 94), []],
      ['one is known only in part: that is a whole piece, too', first(one(88), box(112, 118, DOUBTED), one(300)), some(2, 88), []],
    ];
    for (const [what, cat, seen, expected] of cases) {
      const plan = next(cat, [one(300), seen]);
      expect(
        plan.added.map((p) => `group of ${p.flags.touching}`),
        what,
      ).toEqual(expected);
      // The known ones are seen, and stay as and where they were.
      for (const p of cat.filter((q) => q.table.x < 200)) {
        const u = plan.updates.find((q) => q.id === p.id)!;
        expect([u.status, u.table.lastSeen, u.seen, u.table.x, u.flags, u.outlineMm], what).toEqual(['table', 2, 2, p.table.x, p.flags, p.outlineMm]);
      }
    }
  });

  it('things far behind the table in a very steep photo may be of any size (M10 part 5)', () => {
    const cat = first(one(88), one(200), one(300));
    for (const half of [1e3, 1e5, 1e9]) {
      const far = box(-half, half, { clump: true, touching: 5 }, -half, half);
      const list = apply(cat, next(cat, [one(300), far]));
      // The next photo's are compared with those on the list. (Neither takes long, or this test would never end.)
      const end = apply(list, next(list, [one(300), far, { ...far, flags: { cut: true } }, { ...far, flags: {} }]));
      for (const p of cat) expect(end.find((q) => q.id === p.id)).toMatchObject({ status: 'table', table: { x: p.table.x } });
    }
  });

  it('a piece cut off by the photo’s edge may be the known one whose spot beside it is empty (M10 part 5)', () => {
    const cat = first(one(88), one(300));
    const p = cat.find((r) => r.table.x === 100)!;
    const seen = (list: PieceRow[], f: FoundForCatalog) => {
      const plan = next(list, [f, one(300)], { gone: [p.id] });
      return [plan.missing, plan.moved, plan.added.length];
    };
    // It gets no row of its own, so the known one stays. Not when it lies farther off, or is another known one.
    expect(seen(cat, one(104, { cut: true }))).toEqual([0, 0, 0]);
    expect(seen(cat, one(112, { cut: true }))).toEqual([1, 0, 0]);
    expect(seen([...cat, ...first(one(112))], box(112, 124, { cut: true }))).toEqual([1, 0, 0]);
    // Seen whole, it is recognised there.
    expect(seen(cat, one(104))).toEqual([0, 1, 0]);
  });

  it('a known piece that is seen elsewhere is not one of the touching ones on its spot (M10 part 5)', () => {
    const patch = { blob: new Blob([]), flats: [false, false, false, false] as [boolean, boolean, boolean, boolean], sure: true, fp: fp(7) };
    const cat = first({ ...one(88), patch }, one(300));
    const p = cat.find((r) => r.table.x === 100)!;
    // Two others lie on a part of its spot, or on all of it.
    for (const x of [106, 88]) {
      const plan = next(cat, [some(2, x), { ...one(200), patch }, one(300)]);
      expect(plan).toMatchObject({ moved: 1, added: [{ flags: { touching: 2 } }] });
      expect(plan.updates.find((u) => u.id === p.id)).toMatchObject({ status: 'table', table: { x: 212 } });
    }
    // A group in a list from before has the picture of one of its pieces: seen again, it has none.
    const old = first(some(2, 88)).map((r): PieceRow => ({ ...r, patch: p.patch }));
    expect(next(old, [some(2, 88)]).updates[0]!.patch).toBeNull();
  });

  it('a known piece is one of the touching ones on its spot (M10 part 5)', () => {
    // Between two spots with touching ones: of those where its middle lies, whichever was read first.
    const cat = first(one(88), one(300));
    for (const seen of [
      [some(2, 64, 94), some(2, 96, 144), one(300)],
      [some(2, 96, 144), some(2, 64, 94), one(300)],
    ])
      expect(after(cat, seen)).toEqual([
        [79, 'group of 2'],
        [100, 1],
        [120, 'group of 1'],
        [312, 1],
      ]);
    // Also with only a third of its spot under the end of a long row of them.
    expect(after(first(one(80), one(300)), [some(4, 96), one(300)])).toEqual([
      [92, 1],
      [144, 'group of 3'],
      [312, 1],
    ]);
    // One that waits for the owner's answer still does.
    const waits = cat.map((p): PieceRow => (p.table.x === 100 ? { ...p, status: 'pending', maybe: ['other'] } : p));
    const other: PieceRow = { ...cat[0]!, id: 'other', status: 'missing', table: { ...cat[0]!.table, x: 30, y: 30 } };
    const plan = next([...waits, other], [some(2, 88), one(300)]);
    expect(plan.updates.find((p) => p.table.x === 100)).toMatchObject({ status: 'pending', maybe: ['other'], table: { lastSeen: 2 } });
  });

  it('a group is told apart by a photo that shows all of its spot (M10 part 5)', () => {
    const two = first(some(2, 88));
    const clear = one(115);
    // One of the two has a "?": the group goes, whichever was read first. Not when one is cut off by the photo's edge: that gets no row.
    for (const flags of [DOUBTED, { weak: true }, { cut: true }] as Array<PieceRow['flags']>) {
      const unsure = one(85, flags);
      const both = [
        [97, 1],
        [127, 1],
      ];
      for (const pair of [
        [unsure, clear],
        [clear, unsure],
      ])
        expect(after(two, pair)).toEqual(flags.cut ? [[112, 'group of 2']] : both);
      // Nothing clear in its place: still the group, and what lies there is a part of it.
      const still = next(two, [unsure], {}, 8);
      expect(rows(apply(two, still))).toEqual([[112, 'group of 2']]);
      expect([still.skipped, still.updates[0]!.table.lastSeen]).toEqual([0, 2]);
    }
    expect(after(two, [one(85, { cut: true }), one(115, DOUBTED)], {}, 8)).toEqual([[112, 'group of 2']]);
    // One that is cut off somewhere else doesn't matter, nor one beside it whose outline reaches a little into its spot.
    for (const x of [300, 132])
      expect(after(two, [one(76), one(100), one(x, { cut: true })])).toEqual([
        [88, 1],
        [112, 1],
      ]);
    // Only a part of its spot in the photo, or not known what the photo shows: the rest may still lie there.
    for (const more of [{ view: rightPart }, { view: null }]) {
      expect(after(two, [clear], more, 8)).toEqual([[112, 'group of 2']]);
      expect(next(two, [one(124)], more).removed).toEqual([]);
    }
    expect(after(two, [clear], {}, 8)).toEqual([[127, 1]]);
    // Its spot (88 to 136 mm) has to lie a little inside the photo's edge: two photos never fit together exactly.
    const upTo = (x: number): { view: Vec2[] } => ({
      view: [
        [0, 0],
        [x, 0],
        [x, 300],
        [0, 300],
      ],
    });
    expect(after(two, [one(90)], upTo(137), 8)).toEqual([[112, 'group of 2']]);
    expect(after(two, [one(90)], upTo(139), 8)).toEqual([[102, 1]]);
    // Pale ones on a table where no outline can be checked: they all have a "?", the group too.
    const pale = first(box(88, 136, { clump: true, touching: 2, weak: true }));
    const apart = [one(85, { weak: true }), one(115, { weak: true })];
    expect(after(pale, apart)).toEqual([
      [97, 1],
      [127, 1],
    ]);
    expect(after(pale, [one(85, { weak: true, part: true })])).toEqual([[112, 'group of 2']]);
  });

  it('a group goes when its spot is empty or has something else on it (M10 part 5)', () => {
    const group = first(some(2, 88));
    // Both pushed away from its middle, with a "?" or without: they are listed, the group isn't, and nothing counts as gone.
    for (const flags of [{}, DOUBTED]) {
      const spread = next(group, [one(76, flags), one(124, flags)]);
      expect(rows(apply(group, spread))).toEqual([
        [88, 1],
        [136, 1],
      ]);
      expect([spread.added.length, spread.missing, spread.removed]).toEqual([2, 0, [group[0]!.id]]);
    }
    // Pushed so far that nothing lies there any more, or taken away: when the photo shows the spot empty, not when nothing was found there.
    const empty = { gone: [group[0]!.id] };
    expect(after(group, [one(40), one(160)], empty)).toEqual([
      [52, 1],
      [172, 1],
    ]);
    expect(next(group, [], empty)).toMatchObject({ missing: 0, removed: [group[0]!.id] });
    expect(next(group, [])).toMatchObject({ missing: 0, removed: [] });
    // Not for a neighbour whose outline reaches a little into it, nor for something cut off by the photo's edge.
    expect(after(group, [one(132)])).toEqual([
      [112, 'group of 2'],
      [144, 1],
    ]);
    expect(next(group, [box(121, 170, { cut: true })]).removed).toEqual([]);
    // With printed markers no photo tells what is empty: then it goes when nothing was found there, but not by a much blurrier photo, nor by
    // one that shows only a part of its spot.
    expect(next(group, [one(200)], { gone: null }).removed).toEqual([group[0]!.id]);
    expect(next(group, [one(200)], { gone: null }, 4).removed).toEqual([]);
    expect(next(group, [one(200)], { gone: null, view: rightPart }).removed).toEqual([]);
    // From a list made before this rule, with the group still beside its pieces: the next photo clears it.
    const old = [...group, ...first(one(76), one(124))];
    expect(rows(old)).toHaveLength(3);
    expect(after(old, [one(76), one(124)])).toEqual([
      [88, 1],
      [136, 1],
    ]);
  });

  it('a group of another size is the same row, with this photo’s outline and picture (M10 part 5)', () => {
    const thumb = new Blob(['x']);
    const three = apply([], planMerge([], [{ ...some(3, 88), thumb: new Blob(['old']) }], ctx(6, 1)));
    // One of three taken from it.
    const fewer = next(three, [{ ...some(2, 100), thumb }, one(200)], {}, 4);
    expect(rows(apply(three, fewer))).toEqual([
      [124, 'group of 2'],
      [212, 1],
    ]);
    expect(fewer.updates[0]).toMatchObject({ id: three[0]!.id, areaMm2: 1152, bestPxPerMm: 4, seen: 2, thumbBlobId: three[0]!.thumbBlobId });
    expect(fewer.thumbs).toEqual([{ id: three[0]!.thumbBlobId, blob: thumb }]);
    // One pushed to it; one of four taken from it: about the same place and size, but another group now.
    expect(after(first(some(2, 88)), [some(3, 88)])).toEqual([[124, 'group of 3']]);
    const four = first(some(4, 88));
    expect(after(four, [some(3, 88), one(220)], {}, 4)).toEqual([
      [124, 'group of 3'],
      [232, 1],
    ]);
    // With the known piece beside it: it stands for the others.
    expect(after([...first(some(2, 88)), ...first(one(136))], [some(3, 88)])).toEqual([
      [124, 'group of 2'],
      [148, 1],
    ]);
    // Not when only a part of its spot is in the photo, or the new one is cut off by the edge: it is seen, and stays as it was.
    for (const [seen, more] of [
      [some(3, 88), { view: rightPart }],
      [box(88, 160, { clump: true, touching: 3, cut: true }), {}],
      [box(88, 500, { clump: true, touching: 17, cut: true }), {}],
    ] as const) {
      const plan = next(four, [seen], more, 4);
      expect(plan).toMatchObject({ added: [], removed: [], updates: [{ id: four[0]!.id, table: { x: 136, lastSeen: 2 }, flags: four[0]!.flags, seen: 2 }] });
    }
    // Nor does what lies in its place become a row then: one piece by itself, the others read with a known one beside them.
    const part = next([...four, ...first(one(184))], [one(112), some(3, 136, 208)], { view: rightPart });
    expect([part.added, part.removed]).toEqual([[], []]);
    // Also when two things lie there, and the group was seen by one of them already.
    const beside = [...four, ...first(one(185), one(210))];
    for (const [cat, seen] of [
      [beside, [one(112), some(4, 137, 234)]],
      [beside, [some(4, 137, 234), one(112)]],
      [first(some(5, 88)), [some(2, 112), some(2, 162)]],
    ] as const) {
      const plan = next(cat, [...seen], { view: rightPart }, 8);
      expect([plan.added, plan.removed, plan.updates.map((u) => u.id).sort()]).toEqual([[], [], cat.map((p) => p.id).sort()]);
    }
  });

  it('a big piece taken for touching ones is one piece as soon as a photo reads it so (M10 part 5)', () => {
    const big = (x: number, flags: PieceRow['flags'], half = 15) =>
      found(x, 100, { outlineMm: [x - half, 85, x + half, 85, x + half, 115, x - half, 115], areaMm2: 60 * half, sizeMm: [2 * half, 30], flags });
    const known = (touching: number) => first(big(100, { clump: true, touching }));
    const flags = (cat: PieceRow[], f: FoundForCatalog, px = 5) => apply(cat, next(cat, [f], {}, px)).map((p) => p.flags);
    expect(flags(known(1), big(101, RIGHT_ONE))).toEqual([RIGHT_ONE]);
    // One as big as two only in a sharper photo, and never by an outline with a "?".
    expect(flags(known(2), big(101, RIGHT_ONE))).toEqual([{ clump: true, touching: 2 }]);
    expect(flags(known(2), big(101, RIGHT_ONE), 6)).toEqual([RIGHT_ONE]);
    expect(flags(known(2), big(101, DOUBTED), 6)).toEqual([{ clump: true, touching: 2 }]);
    // One by itself has nothing to spread apart: there a "?" takes the place of the arrows (M10 part 6), unless it takes in more than a piece.
    expect(flags(known(1), big(101, DOUBTED))).toEqual([DOUBTED]);
    expect(flags(known(1), big(108, DOUBTED, 30), 6)).toEqual([{ clump: true, touching: 1 }]);
    // Moved elsewhere, it is a new row in place of the group's: a group is no piece that could be recognised.
    const cat = known(1);
    const moved = next(cat, [big(300, RIGHT_ONE)], { gone: [cat[0]!.id] });
    expect([moved.moved, moved.added.length, moved.removed, moved.ungrouped]).toEqual([0, 1, [cat[0]!.id], 1]);
    // And never the other way round: a known single piece stays one, also when it was pushed a little.
    const single = first(big(100, RIGHT_ONE));
    const again = next(single, [big(106, { clump: true, touching: 1 })], {}, 8);
    expect(again).toMatchObject({ added: [], updates: [{ id: single[0]!.id, flags: RIGHT_ONE, table: { x: 106, lastSeen: 2 } }] });
    // Also one known only from a cut, which is smaller.
    const cut = first(box(88, 104, { split: true }), one(300));
    expect(after(cut, [big(98, { clump: true, touching: 1 }), one(300)])).toEqual([
      [96, 1],
      [312, 1],
    ]);
    // One read as two is not: it may be another one beside it, so its place stays as well.
    const wider = next(first(one(88), one(300)), [some(2, 92, 124), one(300)]);
    expect(wider.added).toEqual([]);
    expect(wider.updates.map((u) => [u.table.x, u.table.lastSeen]).sort()).toEqual([
      [100, 2],
      [312, 2],
    ]);
  });

  it('a known piece pushed against another one is recognised when it is seen alone again (M10 part 5)', () => {
    const cat = first(one(88), one(126));
    const [q, p] = [cat.find((r) => r.table.x === 100)!, cat.find((r) => r.table.x === 138)!];
    // Its spot is seen empty: not there any more, and one more piece lies beside the other one.
    const pushed = next(cat, [some(2, 88)], { gone: [p.id] });
    expect(pushed).toMatchObject({ missing: 1, moved: 0, added: [{ flags: { clump: true, touching: 1 } }] });
    expect(pushed.updates.find((u) => u.id === q.id)).toMatchObject({ status: 'table', table: { x: 100, lastSeen: 2 } });
    const list = apply(cat, pushed);
    const alone = planMerge(list, [one(88), one(114)], { ...ctx(5, 3), view, gone: [] });
    expect(alone).toMatchObject({ missing: 0, moved: 1, added: [], removed: [pushed.added[0]!.id], ungrouped: 1 });
    expect(alone.updates.find((u) => u.id === p.id)).toMatchObject({ status: 'table', table: { x: 126 } });
    // A missing one is not back because touching pieces lie on its old spot now: here two others do.
    const other = apply(apply(cat, next(cat, [one(88)], { gone: [p.id] })), next([], [one(124)]));
    const both = planMerge(other, [some(2, 100)], { ...ctx(5, 3), view, gone: [] });
    expect(apply(other, both).find((r) => r.id === p.id)!.status).toBe('missing');
    expect(both.added).toEqual([]);
  });

  it('pieces from a group that is spread apart are not new ones; one that was put beside it is (M10 part 5)', () => {
    const cat = first(some(3, 88));
    /** New rows (a group's as the pieces it stands for), and how many of them known groups stood for. */
    const news = (seen: FoundForCatalog[], gone: string[] = [], list = cat) => {
      const plan = next(list, seen, { gone });
      return [plan.added.reduce((sum, p) => sum + piecesIn(p.flags), 0), plan.ungrouped];
    };
    expect(news([some(3, 88)])).toEqual([0, 0]);
    expect(news([one(80), one(112), one(144)])).toEqual([3, 3]);
    expect(news([one(76), some(2, 112)])).toEqual([1, 1]);
    expect(news([one(20), one(200), one(240)], [cat[0]!.id])).toEqual([3, 3]);
    // One more in the group: no new row, but a new piece.
    expect(news([some(4, 88)])).toEqual([0, -1]);
    // A group that an older version called missing was not on the table.
    const gone = cat.map((p): PieceRow => ({ ...p, status: 'missing' }));
    expect(news([some(3, 88)], [], gone)).toEqual([0, -3]);
    expect(news([one(80), one(112), one(144)], [], gone)).toEqual([3, 0]);
  });

  it('a part of a piece that is found as well, read as touching pieces, is nothing new (M10 part 5)', () => {
    const cat = first(one(88));
    expect(next(cat, [one(88), box(90, 104, { clump: true, touching: 1 }, 90)])).toMatchObject({ added: [], skipped: 1 });
  });

  it('says what each spot with touching pieces holds: the known ones, about how many others, and whether all are told apart (M10 part 6)', () => {
    const cat = first(one(88), one(112), one(300));
    const nameOf = (list: PieceRow[], id: string) => list.find((p) => p.id === id)!.table.x;
    /** Per spot: which outline of the photo, the middles of the known pieces in it, how many others, and whether nothing is left to tell apart. */
    const spots = (list: PieceRow[], seen: FoundForCatalog[], more: object = {}) =>
      next(list, seen, more).spots.map((s) => [s.found, s.known.map((id) => nameOf(list, id)).sort(), s.rest, s.clear]);
    expect(spots(cat, [one(300), some(2, 88)])).toEqual([[1, [100, 124], 0, true]]);
    // A third one beside them: not known, or cut out of the outline (then it has a row of its own).
    expect(spots(cat, [one(300), some(3, 88)])).toEqual([[1, [100, 124], 1, false]]);
    const part = one(136, { split: true });
    expect(spots(cat, [one(300), some(3, 88), part])).toEqual([[1, [100, 124], 0, true]]);
    expect(rows(apply(cat, next(cat, [one(300), some(3, 88), part])))).toEqual([
      [100, 1],
      [124, 1],
      [148, 1],
      [312, 1],
    ]);
    // Two that nobody knows, for the first time and again; and those cut off by the photo's edge, which aren't used.
    expect(spots(cat, [one(300), some(2, 200)])).toEqual([[1, [], 2, false]]);
    expect(spots([...cat, ...first(some(2, 200))], [some(2, 200)])).toEqual([[0, [], 2, false]]);
    expect(spots(cat, [one(300), box(200, 248, { clump: true, touching: 2, cut: true })])).toEqual([]);
    // All known, but one was pushed against the other: its outline there is not where its row says.
    expect(spots(first(one(88), one(130), one(300)), [one(300), some(2, 88)])).toEqual([[1, [100, 142], 0, false]]);
    // About a piece big in the place of a known one is that piece, wherever in its spot it lies now.
    expect(spots(cat, [one(300), box(87, 113, { clump: true, touching: 1 })])).toEqual([[1, [100], 0, true]]);
    // A bit of a piece that is found as well holds nothing.
    expect(spots(cat, [one(88), box(90, 104, { clump: true, touching: 1 }, 90)])).toEqual([[1, [], 0, true]]);
    // Only a part of a known group's spot in the photo: what lies there is of that group.
    const four = first(some(4, 88), one(184));
    expect(spots(four, [some(3, 136, 208)], { view: rightPart })).toEqual([[0, [196], 2, false]]);
  });

  /** The picture of a seed, `off` by so much from the one with 0 (that is what the two cost). */
  const picture = (seed: number, off = 0): FoundForCatalog['patch'] => ({
    blob: new Blob([]),
    flats: [false, false, false, false],
    sure: true,
    fp: fp(seed).map((v, i) => (i < 48 && i % 3 === 0 ? v + off : v)),
  });
  /** A piece by itself with its picture, and one cut out of touching ones. */
  const like = (x0: number, patch: FoundForCatalog['patch']) => ({ ...one(x0), patch });
  const part = (x0: number, patch: FoundForCatalog['patch']) => ({ ...one(x0, { split: true, checked: true }), patch });

  it('pieces cut out of touching ones: known from elsewhere, new, or not to be told, and then they stay in their group (M10 part 6)', () => {
    const known = first(like(88, picture(1)), like(320, picture(2)), like(360, picture(3)));
    const [two, three] = [320, 360].map((x0) => known.find((p) => p.table.x === x0 + 12)!);
    /** Pieces 2 and 3 aren't at their places any more; two pieces touch elsewhere, the photo's outlines 2 and 3. */
    const seen = (a: FoundForCatalog['patch'], b: FoundForCatalog['patch'], cat = known) => {
      const plan = next(cat, [like(88, picture(1)), some(2, 200), part(200, a), part(224, b)], { gone: [two!.id, three!.id] });
      const { moved, missing, pending, added, spots } = plan;
      return {
        plan,
        is: { moved, missing, pending, added: added.map((p) => piecesIn(p.flags)), rest: spots[0]!.rest, clear: spots[0]!.clear, unsure: spots[0]!.unsure },
      };
    };
    const told = { rest: 0, clear: true, unsure: [] };
    // Like none of them: both are new, and nothing is left of the group.
    const fresh = seen(picture(8), picture(9));
    expect(fresh.is).toEqual({ moved: 0, missing: 2, pending: 0, added: [1, 1], ...told });
    expect(rows(apply(known, fresh.plan))).toEqual([
      [100, 1],
      [212, 1],
      [236, 1],
    ]);
    // The first one is piece 2, pushed there.
    const moved = seen(picture(2, 14), picture(9));
    expect(moved.is).toEqual({ moved: 1, missing: 1, pending: 0, added: [1], ...told });
    expect(moved.plan.updates.find((u) => u.id === two!.id)).toMatchObject({ status: 'table', table: { x: 212 } });
    // It may be: it stays in the group, whose row stands for it alone, and there is nothing to check.
    const unsure = seen(picture(2, 16), picture(9));
    expect(unsure.is).toEqual({ moved: 0, missing: 2, pending: 0, added: [1, 1], rest: 1, clear: false, unsure: [2] });
    expect(rows(apply(known, unsure.plan))).toEqual([
      [100, 1],
      [224, 'group of 1'],
      [236, 1],
    ]);
    // So it does where two pieces are as good, or no picture can be compared, whatever its outline looks like; also when they went earlier.
    const alike = known.map((p) => (p.id === three!.id ? { ...p, patch: { ...p.patch!, fp: fp(2) } } : p));
    const earlier = known.map((p): PieceRow => (p.id === known[0]!.id ? p : { ...p, status: 'missing' }));
    expect(seen(picture(2, 5), picture(9), alike).is).toMatchObject({ moved: 0, unsure: [2] });
    const blank = next(known, [like(88, picture(1)), like(360, picture(3)), some(2, 200), part(200, picture(8)), part(224, null)], { gone: [two!.id] });
    expect(blank).toMatchObject({ moved: 0, missing: 1, pending: 0, spots: [{ rest: 1, unsure: [4] }] });
    expect(seen(picture(2, 16), picture(3, 16), earlier).is).toEqual({ moved: 0, missing: 0, pending: 0, added: [2], rest: 2, clear: false, unsure: [2, 3] });
    // Less alike than that it is a new one, where a piece by itself would still pass for the known one.
    expect(seen(picture(2, 19), picture(9)).is).toEqual({ moved: 0, missing: 2, pending: 0, added: [1, 1], ...told });
    expect(next(known, [like(200, picture(2, 19))], { gone: [two!.id] })).toMatchObject({ moved: 1, added: [] });
    // Spread apart, it is recognised, and the group goes.
    const list = apply(known, unsure.plan);
    const apart = planMerge(list, [like(88, picture(1)), like(180, picture(2)), like(224, picture(9))], { ...ctx(5, 3), view, gone: [] });
    expect(rows(apply(list, apart))).toEqual([
      [100, 1],
      [192, 1],
      [236, 1],
    ]);
    expect(apart).toMatchObject({ moved: 1, added: [], ungrouped: 1 });
  });

  it('a new piece put down against another one is not a known one that lies among touching ones elsewhere (M10 part 6)', () => {
    const cat = first(like(88, picture(1)), like(112, picture(2)), like(320, picture(3)));
    for (const off of [0, 5, 13]) {
      // It looks like the first of the two that touch, which are read as one outline: they are known, so nothing is cut there.
      const plan = next(cat, [some(2, 88), some(2, 320), part(344, picture(1, off))]);
      expect(plan).toMatchObject({
        moved: 0,
        missing: 0,
        pending: 0,
        spots: [
          { rest: 0, clear: true },
          { rest: 0, clear: true, unsure: [] },
        ],
      });
      expect(rows(apply(cat, plan))).toEqual([
        [100, 1],
        [124, 1],
        [332, 1],
        [356, 1],
      ]);
    }
    // With that spot empty it is that one.
    const away = next(cat, [like(112, picture(2)), some(2, 320), part(344, picture(1, 5))], { gone: [cat.find((p) => p.table.x === 100)!.id] });
    expect(away).toMatchObject({ moved: 1, missing: 0, added: [] });
  });

  it('a new piece put down against another one is hardly one that has been gone for longer (M10 part 6)', () => {
    const start = first(like(88, picture(1)), like(320, picture(2)));
    const photo = (cat: PieceRow[], now: number, ...more: FoundForCatalog[]) => {
      const plan = planMerge(cat, [like(88, picture(1)), ...more], { ...ctx(5, now), view, gone: now === 2 ? [start.find((p) => p.table.x === 332)!.id] : [] });
      return { plan, cat: apply(cat, plan) };
    };
    const pair = (off: number) => [some(2, 200), part(200, picture(2, off)), part(224, picture(9))];
    const left = photo(start, 2).cat;
    // The photo before this one was the first without it: it may be that one. Two photos later it is a new one, unless it is clearly that one.
    expect(photo(left, 3, ...pair(16)).plan).toMatchObject({ moved: 0, pending: 0, spots: [{ rest: 1, unsure: [2] }] });
    const later = photo(left, 3).cat;
    const fresh = photo(later, 4, ...pair(16));
    expect(fresh.plan).toMatchObject({ moved: 0, pending: 0, spots: [{ rest: 0, clear: true, unsure: [] }] });
    expect(rows(fresh.cat)).toEqual([
      [100, 1],
      [212, 1],
      [236, 1],
    ]);
    expect(photo(later, 4, ...pair(8)).plan).toMatchObject({ moved: 1, pending: 0, spots: [{ rest: 0, unsure: [] }] });
  });

  it('an unsure one stays counted beside a piece that is back in its place, and beside a group at the photo’s edge (M10 part 6)', () => {
    const cat = first(like(88, picture(1)), like(200, picture(2)), like(320, picture(3)));
    const gone = cat.filter((p) => p.table.x > 200).map((p) => p.id);
    const without = apply(cat, next(cat, [like(88, picture(1))], { gone }));
    expect(rows(without)).toEqual([[100, 1]]);
    // Half of the outline is the one that is back: what else is in it is no bit of that one.
    const both = planMerge(without, [like(88, picture(1)), some(2, 200), part(200, picture(2)), part(224, picture(3, 16))], { ...ctx(5, 3), view, gone: [] });
    expect(both).toMatchObject({ moved: 0, pending: 0, skipped: 0, spots: [{ rest: 1, clear: false, unsure: [3] }] });
    expect(rows(apply(without, both))).toEqual([
      [100, 1],
      [212, 1],
      [224, 'group of 1'],
    ]);
    // A known group that the photo shows in part, both of its pieces cut out now; the third one beside it is unsure.
    const edge = apply(
      without.filter((p) => p.table.x !== 212),
      next([], [some(2, 224)]),
    );
    const upTo: Vec2[] = [
      [0, 0],
      [273, 0],
      [273, 300],
      [0, 300],
    ];
    const plan = planMerge(edge, [like(88, picture(1)), some(3, 200), part(200, picture(3, 16)), part(224, picture(8)), part(248, picture(9))], {
      ...ctx(5, 3),
      view: upTo,
      gone: [],
    });
    expect(plan).toMatchObject({ added: [], removed: [], pending: 0, spots: [{ known: [], rest: 1, clear: false, unsure: [2] }] });
  });

  it('a piece to check that this photo settles goes by the name of the piece it is, also in a spot with touching ones (M10 part 6)', () => {
    // It may be the one from 600 or the one from 700; then the one at 600 is seen in its place, while it touches a new one itself.
    const cat = apply([], planMerge([], [withFp(100, 100, 1), withFp(600, 100, 7), withFp(700, 100, 7)], ctx(4.5, 1)));
    const cat2 = apply(cat, planMerge(cat, [withFp(100, 100, 1), withFp(250, 200, 7)], { ...ctx(4, 2), view }));
    const waits = cat2.find((p) => p.status === 'pending')!;
    const wide: Vec2[] = [
      [0, 0],
      [800, 0],
      [800, 300],
      [0, 300],
    ];
    const touching = found(262, 200, {
      outlineMm: [238, 188, 286, 188, 286, 212, 238, 212],
      areaMm2: 1152,
      sizeMm: [48, 24],
      flags: { clump: true, touching: 2 },
    });
    const plan = planMerge(cat2, [withFp(100, 100, 1), touching, withFp(600, 100, 7)], { ...ctx(4, 3), view: wide, gone: [] });
    const from700 = cat.find((p) => p.table.x === 700)!.id;
    expect(plan.merged).toEqual([{ from: waits.id, into: from700 }]);
    expect(plan.spots).toMatchObject([{ found: 1, known: [from700], rest: 1, clear: false }]);
  });

  it('touching pieces already known are those pieces; a fragment of a matched piece is not a new piece', () => {
    const cat = apply([], planMerge([], [found(100, 100), found(126, 100)], ctx(4, 1)));
    const clump = found(113, 100, { outlineMm: [88, 88, 138, 88, 138, 112, 88, 112], areaMm2: 1200, sizeMm: [50, 24], flags: { clump: true } });
    const plan = planMerge(cat, [clump], { ...ctx(4, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.updates.map((u) => u.id).sort()).toEqual(cat.map((c) => c.id).sort());
    const frag = found(108, 100, { outlineMm: [104, 92, 112, 92, 112, 108, 104, 108], areaMm2: 128, sizeMm: [8, 16] });
    const plan2 = planMerge(cat, [found(100, 100), frag, found(126, 100)], { ...ctx(4, 3), view });
    expect(plan2.added).toHaveLength(0);
  });

  it('with fingerprints: a piece moved into view from outside it is recognised', () => {
    // Known pieces at x = 100 and 600 (the second is outside the next photo's view).
    const cat = apply([], planMerge([], [withFp(100, 100, 1), withFp(600, 100, 2)], ctx(4, 1)));
    // Piece 2 now lies at (250, 200), inside the view; piece 1 is still there.
    const plan = planMerge(cat, [withFp(100, 100, 1), withFp(250, 200, 2)], { ...ctx(4, 2), view });
    expect(plan.added).toHaveLength(0);
    expect(plan.moved).toBe(1);
    expect(plan.updates.find((u) => u.table.x === 250)!.id).toBe(cat.find((c) => c.table.x === 600)!.id);
  });

  it('unsure which piece it is: kept as a piece to check, then settled by a later scan', () => {
    // Two look-alike pieces out of view; one shows up in view: it may be either.
    const cat = apply([], planMerge([], [withFp(100, 100, 1), withFp(600, 100, 7), withFp(700, 100, 7)], ctx(4.5, 1)));
    const plan = planMerge(cat, [withFp(100, 100, 1), withFp(250, 200, 7)], { ...ctx(4, 2), view });
    expect(plan.pending).toBe(1);
    const p = plan.added[0]!;
    expect(p.status).toBe('pending');
    expect(p.maybe!.sort()).toEqual(
      cat
        .filter((c) => c.table.x >= 600)
        .map((c) => c.id)
        .sort(),
    );
    const cat2 = apply(cat, plan);
    // A later wide photo sees the one at 600 still there: the piece to check is the one from 700.
    const wide: Vec2[] = [
      [0, 0],
      [800, 0],
      [800, 300],
      [0, 300],
    ];
    const plan2 = planMerge(cat2, [withFp(100, 100, 1), withFp(250, 200, 7), withFp(600, 100, 7)], { ...ctx(4, 3), view: wide });
    const into = cat.find((c) => c.table.x === 700)!.id;
    expect(plan2.merged).toEqual([{ from: p.id, into }]);
    // With the later photo's outline, and its sharpness.
    expect(plan2.updates.find((u) => u.id === into)).toMatchObject({ table: { x: 250 }, bestPxPerMm: 4 });
    expect(plan2.removed).toEqual([p.id]);
    expect(plan2.added).toHaveLength(0);
  });

  it('a new batch (M7): pieces spread out again are read as new pieces; set-aside ones are never marked missing', () => {
    const cat = apply([], planMerge([], [withFp(100, 100, 1), withFp(150, 100, 2)], ctx(4, 1)));
    const aside = cat.map((p) => ({ ...p, status: 'aside' as const }));
    // Piece 2 lies where piece 1 used to be (another layout: old spots mean nothing), and a new piece.
    const plan = planMerge(aside, [withFp(100, 100, 2), withFp(50, 250, 9)], { ...ctx(4, 2), view });
    expect(plan.back).toBe(0);
    expect(plan.updates).toHaveLength(0);
    expect(plan.added).toHaveLength(2);
    expect(plan.added.every((p) => p.status === 'table')).toBe(true);
    expect(plan.missing).toBe(0);
  });

  it('a new batch with many pieces set aside: while picture matching is off, they are not even compared (speed, 2026-11-10)', () => {
    // 600 set-aside pieces whose outline or picture would be read if they were compared with the
    // new photo's pieces: that froze the screen for 2–3 s after the first photo of a new batch.
    let looked = 0;
    const base = apply([], planMerge([], [withFp(100, 100, 1)], ctx(4, 1)))[0]!;
    const aside = Array.from({ length: 600 }, (_, i): PieceRow => {
      const row = { ...base, id: `aside-${i}`, status: 'aside' as const, table: { ...base.table, x: 20 + (i % 30) * 12, y: 20 + Math.floor(i / 30) * 12 } };
      return Object.defineProperties(row, {
        outlineMm: { get: () => (looked++, base.outlineMm), enumerable: true },
        patch: { get: () => (looked++, base.patch), enumerable: true },
      });
    });
    const sightings = Array.from({ length: 300 }, (_, i) => withFp(20 + (i % 20) * 18, 20 + Math.floor(i / 20) * 18, i % 2 ? 1 : 100 + i));
    const plan = planMerge(aside, sightings, { ...ctx(4, 2), view });
    expect(looked).toBe(0);
    expect(plan.added).toHaveLength(300);
    expect(plan.back + plan.pending + plan.missing + plan.updates.length).toBe(0);
  });

  it('a new batch, with picture matching switched on (BATCH, for tuning): set-aside pieces come back recognised', () => {
    const save = { ...BATCH };
    BATCH.asideCost = 12;
    try {
      const cat = apply([], planMerge([], [withFp(100, 100, 1), withFp(150, 100, 2), withFp(200, 100, 3)], ctx(4, 1)));
      // A new batch: all set aside. The new table's first photo has piece 2 at the spot where piece 1
      // used to be (another layout: old spots mean nothing), piece 3 elsewhere, and a new piece.
      const aside = cat.map((p) => ({ ...p, status: 'aside' as const }));
      const plan = planMerge(aside, [withFp(100, 100, 2), withFp(300, 250, 3), withFp(50, 250, 9)], { ...ctx(4, 2), view });
      expect(plan.back).toBe(2);
      expect(plan.moved).toBe(2);
      expect(plan.added).toHaveLength(1);
      const back = new Map(plan.updates.map((u) => [u.id, u]));
      expect(back.get(cat[1]!.id)).toMatchObject({ status: 'table', table: { x: 100, y: 100 } });
      expect(back.get(cat[2]!.id)).toMatchObject({ status: 'table', table: { x: 300, y: 250 } });
      // Piece 1 stays aside (not seen), and is never marked missing.
      expect(back.has(cat[0]!.id)).toBe(false);
      expect(plan.missing).toBe(0);
    } finally {
      Object.assign(BATCH, save);
    }
  });

  it('a new batch: a sighting that looks like two set-aside pieces is a new piece, not a piece to check', () => {
    const cat = apply([], planMerge([], [withFp(100, 100, 7), withFp(150, 100, 7)], ctx(4, 1)));
    const aside = cat.map((p) => ({ ...p, status: 'aside' as const }));
    const plan = planMerge(aside, [withFp(200, 200, 7)], { ...ctx(4, 2), view });
    expect(plan.back).toBe(0);
    expect(plan.pending).toBe(0);
    expect(plan.added).toHaveLength(1);
    expect(plan.added[0]!.status).toBe('table');
  });

  it('a new batch, with picture matching switched on: a set-aside piece is taken back only on a very clear match', () => {
    const save = { ...BATCH };
    BATCH.asideCost = 12;
    try {
      const cat = apply([], planMerge([], [withFp(100, 100, 3)], ctx(4, 1)));
      const aside = cat.map((p) => ({ ...p, status: 'aside' as const }));
      // The same picture slightly changed (light, a corner read differently): still clear.
      const near = fp(3).map((v, i) => v + (i % 5 === 0 ? 2 : 0));
      const same = planMerge(aside, [found(200, 200, { patch: { blob: new Blob([]), flats: [false, false, false, false], sure: true, fp: near } })], {
        ...ctx(4, 2),
        view,
      });
      expect(same.back).toBe(1);
      // Another piece's picture: a new piece.
      const other = planMerge(aside, [withFp(200, 200, 4)], { ...ctx(4, 3), view });
      expect(other.back).toBe(0);
      expect(other.added).toHaveLength(1);
    } finally {
      Object.assign(BATCH, save);
    }
  });

  it.each<[string, PieceRow['flags']]>([
    ['another piece', {}],
    ['another pale piece', { pale: true, checked: true }],
  ])('%s put down on a known piece’s spot: very different picture and outline, not merged', (_, flags) => {
    const cat = apply([], planMerge([], [withFp(100, 100, 1, { flags })], ctx(4, 1)));
    // Same place, a different picture and a different outline: narrower and longer, so that neither lies in the other.
    const other = withFp(100, 100, 9, { outlineMm: [90, 80, 110, 80, 110, 120, 90, 120], areaMm2: 460, flags });
    const plan = planMerge(cat, [other], { ...ctx(4, 2), view });
    expect(plan.updates.filter((u) => u.status === 'table' && u.table.lastSeen === 2)).toHaveLength(0);
  });

  it('a piece outlined a third too small in one of two photos is one piece, although picture and outline differ (M10 part 5)', () => {
    const right = { flags: { checked: true } };
    const whole = withFp(100, 100, 1, { ...right, areaMm2: 576 });
    // The part without its right third; the picture was taken from that part.
    const small = withFp(96, 100, 9, { ...right, outlineMm: [88, 88, 104, 88, 104, 112, 88, 112], areaMm2: 384, sizeMm: [16, 24] });
    for (const [first, then] of [
      [whole, small],
      [small, whole],
    ] as const) {
      const cat = apply([], planMerge([], [first], ctx(4, 1)));
      const plan = planMerge(cat, [then], { ...ctx(4, 2), view });
      expect(plan.added).toHaveLength(0);
      expect(plan.missing).toBe(0);
      // The known outline stays, and so does its spot: the middle of a part is not the piece's.
      expect(plan.updates).toMatchObject([{ id: cat[0]!.id, status: 'table', seen: 2, areaMm2: first.areaMm2, table: { x: first.centreMm[0], y: 100 } }]);
      // So the next photo's small outline is still seen to lie in it.
      const again = planMerge(apply(cat, plan), [small], { ...ctx(4, 3), view });
      expect(again.added).toHaveLength(0);
    }
    // Pushed a little, and outlined as before: at its new spot.
    const cat = apply([], planMerge([], [whole], ctx(4, 1)));
    expect(planMerge(cat, [withFp(103, 98, 1, { ...right, areaMm2: 576 })], { ...ctx(4, 2), view }).updates[0]!.table).toMatchObject({ x: 103, y: 98 });
  });
});
