/** What a photo shows once its pieces are on the list (src/app/photoPieces.ts, M10 part 6): the result card and the outlines say the same. */
import { describe, expect, it } from 'vitest';
import { shownCounts, shownOutlines, shownPieces } from '../../src/app/photoPieces';
import { planMerge, type FoundForCatalog, type MergePlan } from '../../src/project/catalog';
import type { PieceFlags, PieceRow } from '../../src/project/types';

const found = (...flags: PieceFlags[]) => flags.map((f) => ({ flags: f }));
const row = (id: string, x: number, flags: PieceFlags = {}) =>
  ({ id, flags, table: { x, y: 50, angleDeg: 0, lastSeen: 1, snapId: 's' }, outlineMm: [-10, -10, 10, -10, 10, 10, -10, 10] }) as unknown as PieceRow;
const rows = new Map([row('a', 100), row('b', 120, { weak: true, checked: true }), row('c', 140, { weak: true, part: true })].map((p) => [p.id, p]));
const spot = (known: string[], rest: number, clear = !rest, unsure: number[] = []): MergePlan['spots'] => [{ found: 0, known, rest, clear, unsure }];
const TOUCHING = { clump: true, touching: 3 };

describe('what a photo shows', () => {
  it('without the list (or before its pieces are on it): all as it was found', () => {
    const shown = shownPieces(found({}, { weak: true }, { weak: true, part: true }, TOUCHING, { clump: true }));
    expect(shown.map((p) => [p.outline, p.flag, p.part, p.holds])).toEqual([
      [0, 'ok', false, 1],
      [1, 'weak', false, 1],
      [2, 'weak', true, 1],
      [3, 'clump', false, 3],
      [4, 'clump', false, 1],
    ]);
    expect(shownCounts(shown)).toEqual({ count: 7, about: true, ready: 1, faint: 1, part: 1, clumps: 2, inClumps: 4 });
  });

  it('cut off by the photo’s edge: not counted; touching things and those with a "?" aren’t drawn either', () => {
    const shown = shownPieces(found({ cut: true }, { cut: true, weak: true }, { cut: true, clump: true, touching: 9 }, {}));
    expect(shown.map((p) => [p.outline, p.holds])).toEqual([
      [0, 0],
      [3, 1],
    ]);
    expect(shownCounts(shown)).toMatchObject({ count: 1, about: false, ready: 1, clumps: 0 });
  });

  it('touching pieces that are all known one by one are those pieces, with their own marks', () => {
    const shown = shownPieces(found(TOUCHING, {}), spot(['a', 'b', 'c'], 0), rows);
    expect(shown.map((p) => [typeof p.outline === 'number' ? p.outline : p.outline.id, p.flag, p.part])).toEqual([
      ['a', 'ok', false],
      ['b', 'weak', false],
      ['c', 'weak', true],
      [1, 'ok', false],
    ]);
    expect(shownCounts(shown)).toEqual({ count: 4, about: false, ready: 2, faint: 1, part: 1, clumps: 0, inClumps: 0 });
    // Nothing of its own in the spot (its parts have outlines of their own): nothing is drawn for it.
    expect(shownPieces(found(TOUCHING), spot([], 0), rows)).toEqual([]);
  });

  it('a part that may be a known piece or not belongs to its spot; the others are drawn and counted by themselves', () => {
    const shown = shownPieces(found(TOUCHING, { split: true }, { split: true }, {}), spot(['a'], 1, false, [2]), rows);
    expect(shown.map((p) => [p.outline, p.flag, p.holds])).toEqual([
      [0, 'clump', 2],
      [1, 'ok', 1],
      [3, 'ok', 1],
    ]);
  });

  it('one mark for the whole spot when others are in it, or a known one lies out of its place', () => {
    for (const [s, holds] of [
      [spot(['a', 'b'], 2), 4],
      [spot(['a', 'b'], 0, false), 2],
      [spot([], 1), 1],
    ] as Array<[MergePlan['spots'], number]>)
      expect(shownPieces(found(TOUCHING), s, rows)).toEqual([{ outline: 0, flag: 'clump', part: false, holds }]);
  });

  it('a known piece’s outline is drawn where the photo shows it', () => {
    const shown = shownPieces(found(TOUCHING, {}), spot(['a'], 0), rows);
    // Half a mm to a photo px, the table's corner at (−20, 0); the preview a quarter as big as the photo.
    const photo = { imgToTable: [0.5, 0, 20, 0, 0.5, 0, 0, 0, 1] as [number, number, number, number, number, number, number, number, number], scale: 0.25 };
    const drawn = shownOutlines(
      shown,
      [
        [0, 0, 1, 0, 1, 1],
        [5, 5, 6, 5, 6, 6],
      ],
      photo,
    );
    expect(drawn).toEqual([
      { points: [35, 20, 45, 20, 45, 30, 35, 30], flag: 'ok' },
      { points: [5, 5, 6, 5, 6, 6], flag: 'ok' },
    ]);
    expect(shownOutlines(shown, [[], [5, 5, 6, 5, 6, 6]], null)).toHaveLength(1);
  });

  it('counts the pieces that the list gets from the photo', () => {
    const box = (x0: number, x1: number, flags: PieceFlags = {}): FoundForCatalog => ({
      outlineMm: [x0, 88, x1, 88, x1, 112, x0, 112],
      centreMm: [(x0 + x1) / 2, 100],
      angleDeg: 0,
      areaMm2: (x1 - x0) * 24,
      sizeMm: [Math.max(24, x1 - x0), Math.min(24, x1 - x0)],
      meanLab: [50, 0, 0],
      hueHist: [1, 0, 0, 0, 0, 0, 0, 0],
      flags,
    });
    let n = 0;
    const merge = (cat: PieceRow[], seen: FoundForCatalog[], now: number, wide = 400) => {
      const plan = planMerge(cat, seen, {
        projectId: 'p',
        snapId: `s${now}`,
        pxPerMm: 5,
        now,
        newId: () => `n${n++}`,
        thumbId: (id) => id,
        view: [
          [0, 0],
          [wide, 0],
          [wide, 300],
          [0, 300],
        ],
        gone: [],
      });
      const by = new Map(cat.map((p) => [p.id, p]));
      for (const p of [...plan.updates, ...plan.added]) by.set(p.id, p);
      for (const id of plan.removed) by.delete(id);
      return { all: [...by.values()], counts: shownCounts(shownPieces(seen, plan.spots, by)) };
    };
    const onList = (all: PieceRow[]) => all.filter((p) => p.status === 'table').reduce((sum, p) => sum + (p.flags.clump ? p.flags.touching! : 1), 0);
    const first = merge([], [box(88, 112), box(112, 136), box(300, 324)], 1);
    const cases: Array<[string, FoundForCatalog[], number, number]> = [
      ['two known ones read as one', [box(88, 136, { clump: true, touching: 2 }), box(300, 324)], 3, 0],
      ['with another one beside them', [box(88, 160, { clump: true, touching: 3 }), box(300, 324)], 4, 1],
      ['that one cut out of them', [box(88, 160, { clump: true, touching: 3 }), box(136, 160, { split: true }), box(300, 324)], 4, 0],
      ['two new ones, nothing known there', [box(88, 112), box(112, 136), box(200, 248, { clump: true, touching: 2 }), box(300, 324)], 5, 1],
    ];
    for (const [what, seen, count, clumps] of cases) {
      const { all, counts } = merge(first.all, seen, 2);
      expect([counts.count, counts.clumps], what).toEqual([count, clumps]);
      expect(onList(all), what).toBe(count);
    }
    // A known group at the photo's edge, told apart now: its pieces count once (review: "about 5" for these 3, M10 part 6).
    const group = merge([], [box(88, 112), box(112, 160, { clump: true, touching: 2 })], 1);
    for (const parts of [[box(112, 136, { split: true }), box(136, 160, { split: true })], []]) {
      const { all, counts } = merge(group.all, [box(88, 160, { clump: true, touching: 3 }), ...parts], 2, 161);
      expect([counts.count, counts.clumps, onList(all)]).toEqual([3, parts.length ? 0 : 1, 3]);
    }
  });
});
