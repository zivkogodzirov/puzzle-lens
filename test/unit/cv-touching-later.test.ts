/**
 * Touching pieces on a later photo of the same table (M10 part 6), on drawn tables: what the scan makes of them (src/cv/scanMarkerless.ts),
 * what becomes of the list (src/project/catalog.ts), and what the photo and the result card show (src/app/photoPieces.ts). The rules
 * themselves: cv-split-clumps, project-catalog and app-photo-pieces.test.ts.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { shownCounts, shownPieces } from '../../src/app/photoPieces';
import { SEG } from '../../src/cv/pieceFinder';
import { scanMarkerless } from '../../src/cv/scanMarkerless';
import { applyH } from '../../src/geo/homography';
import { planMerge } from '../../src/project/catalog';
import type { PieceRow, Vec2 } from '../../src/project/types';
import { getCv, type Cv } from '../helpers/cv';
import { DARK, drawTable, inOutline, piece, type Point, type Rgb } from '../helpers/drawnTable';

const COLOURS: Rgb[] = [DARK, [150, 110, 90], [90, 130, 80]];
/** 30 spots, not quite in line. */
const AT: Point[] = [0, 1, 2, 3, 4].flatMap((j) =>
  [0, 1, 2, 3, 4, 5].map((i): Point => [170 + i * 240 + 17 * ((j * 3 + i * 5) % 5), 140 + j * 225 + 13 * ((j * 2 + i * 3) % 7)]),
);
const [X, Y] = AT[8]!;
/** So far apart, a piece's knob is against the next one's side. */
const AGAINST = 88;

/** The table with some of its pieces elsewhere or gone (null). Pieces 7 and 14 aren't there from the start. */
const table = (other: Record<number, Point | null>, [dx, dy]: Point = [0, 0]) =>
  drawTable(
    AT.flatMap((usual, i) => {
      const at = i in other ? other[i] : i === 7 || i === 14 ? null : usual;
      return at ? [piece([at[0] + dx, at[1] + dy], COLOURS[i % 3]!)] : [];
    }),
  );

describe('touching pieces on a later photo', () => {
  let cv: Cv;
  beforeAll(async () => {
    cv = await getCv();
  });
  afterEach(() => {
    SEG.rims = true;
  });

  /** One more photo of the table, as the app's Scan screen does it. */
  const add = (rows: PieceRow[], img: ReturnType<typeof drawTable>) => {
    const r = scanMarkerless(cv, img, { catalog: rows, pitchMm: 18.6, zoom: 1, kind: 'overview', table: null, ppmHint: 4.4 });
    expect(r.registered).toBe(true);
    const corners: Vec2[] = [
      [0, 0],
      [img.width - 1, 0],
      [img.width - 1, img.height - 1],
      [0, img.height - 1],
    ];
    const now = Math.max(0, ...rows.map((p) => p.table.lastSeen)) + 1;
    let n = 0;
    const plan = planMerge(rows, r.pieces, {
      projectId: 'p',
      snapId: `s${now}`,
      pxPerMm: r.pxPerMm!,
      now,
      newId: () => `${now}-${n++}`,
      thumbId: (id) => id,
      view: corners.map((c) => applyH(r.imgToCatalog!, c)),
      gone: r.gone,
    });
    const by = new Map(rows.map((p) => [p.id, p]));
    for (const p of [...plan.updates, ...plan.added]) by.set(p.id, p);
    for (const id of plan.removed) by.delete(id);
    const shown = shownCounts(shownPieces(r.pieces, plan.spots, by));
    return { r, plan, rows: [...by.values()], shown };
  };
  const onTable = (rows: PieceRow[]) => rows.filter((p) => p.status === 'table');
  /** What lies in the photo at a point: the flags of each outline there. */
  const at = (r: ReturnType<typeof add>['r'], x: number, y: number) =>
    r.pieces.filter((p) => inOutline(p.outlineImg, x, y)).map((p) => (p.flags.clump ? `touching ${p.flags.touching}` : p.flags.split ? 'part' : 'one'));

  it('by their rims they are told apart at once, new and known ones (M10 part 9)', () => {
    for (const [name, before, now, added] of [
      ['a new one against a known one', {}, { 7: [X + AGAINST, Y] }, 1],
      ['two known ones that touch now', { 7: [X + 102, Y] }, { 7: [X + AGAINST, Y] }, 0],
      ['two known ones that came together', { 7: [X + 128, Y] }, { 7: [X + AGAINST, Y] }, 0],
    ] as Array<[string, Record<number, Point | null>, Record<number, Point>, number]>) {
      const known = add([], table(before)).rows;
      const next = add(known, table(now, [20, -15]));
      expect([at(next.r, X + 20, Y - 15), at(next.r, X + 20 + AGAINST, Y - 15)], name).toEqual([['one'], ['one']]);
      expect(next.plan, name).toMatchObject({ missing: 0, pending: 0, spots: [] });
      expect([next.plan.added.length, onTable(next.rows).length], name).toEqual([added, 29]);
      expect(next.shown, name).toMatchObject({ count: 29, about: false, clumps: 0 });
    }
  }, 60_000);

  // From here on without that, as where their rims don't show well enough.
  it('two new ones: told apart, and each on the list', () => {
    SEG.rims = false;
    const known = add([], table({ 8: null })).rows;
    expect(known).toHaveLength(27);
    const next = add(known, table({ 7: [X, Y], 8: [X + AGAINST, Y] }, [20, -15]));
    expect([at(next.r, X + 20, Y - 15), at(next.r, X + 20 + AGAINST, Y - 15)]).toEqual([
      ['touching 2', 'part'],
      ['touching 2', 'part'],
    ]);
    expect(next.plan).toMatchObject({ moved: 0, missing: 0, pending: 0, spots: [{ known: [], rest: 0, clear: true }] });
    expect([next.plan.added.length, onTable(next.rows).length]).toEqual([2, 29]);
    expect(next.shown).toMatchObject({ count: 29, about: false, clumps: 0 });
    // Seen a third time, they are those two.
    const third = add(next.rows, table({ 7: [X, Y], 8: [X + AGAINST, Y] }, [-10, 10]));
    expect([third.plan.added.length, onTable(third.rows).length]).toEqual([0, 29]);
    expect(third.shown).toMatchObject({ count: 29, about: false, clumps: 0 });
  }, 60_000);

  it('the same with a known piece away from its place: told apart as well, but for one that may be that piece', () => {
    SEG.rims = false;
    const known = add([], table({ 8: null })).rows;
    const pushed = { 7: [X, Y] as Point, 8: [X + AGAINST, Y] as Point };
    // A dark one is gone: neither of the two is that one.
    const next = add(known, table({ ...pushed, 18: null }, [20, -15]));
    expect(next.plan).toMatchObject({ missing: 1, moved: 0, pending: 0, spots: [{ known: [], rest: 0, clear: true }] });
    expect([next.plan.added.length, onTable(next.rows).length]).toEqual([2, 28]);
    expect(next.shown).toMatchObject({ count: 28, about: false, clumps: 0 });
    // So are those put down later, with that one still away.
    const [x, y] = AT[13]!;
    const third = add(next.rows, table({ ...pushed, 18: null, 14: [x + AGAINST, y] }, [-10, 10]));
    expect([third.plan.missing, third.plan.added.length, onTable(third.rows).length]).toEqual([0, 1, 29]);
    expect(third.shown).toMatchObject({ count: 29, about: false, clumps: 0 });
    // One like the second of them is gone (no pictures are compared in this test): that one stays in their outline.
    const alike = add(known, table({ ...pushed, 20: null }, [20, -15]));
    expect(alike.plan).toMatchObject({ missing: 1, moved: 0, pending: 0, spots: [{ known: [], rest: 1, clear: false }] });
    expect(alike.plan.added.map((p) => p.flags.touching ?? 0)).toEqual([0, 1]);
    expect(alike.shown).toMatchObject({ count: 28, clumps: 1, inClumps: 1 });
  }, 60_000);

  it('a new one against a known one: the new one is cut out, the known one stays as it was', () => {
    SEG.rims = false;
    const known = add([], table({})).rows;
    expect(known).toHaveLength(28);
    const next = add(known, table({ 7: [X + AGAINST, Y] }, [20, -15]));
    expect([at(next.r, X + 20, Y - 15), at(next.r, X + 20 + AGAINST, Y - 15)]).toEqual([['touching 2'], ['touching 2', 'part']]);
    const old = known.find((p) =>
      inOutline(
        p.outlineMm.map((v, k) => v + (k % 2 ? p.table.y : p.table.x)),
        ...applyH(next.r.imgToCatalog!, [X + 20, Y - 15]),
      ),
    )!;
    expect(next.plan.spots).toMatchObject([{ known: [old.id], rest: 0, clear: true }]);
    expect(next.rows.find((p) => p.id === old.id)).toMatchObject({ status: 'table', outlineMm: old.outlineMm, seen: 2 });
    expect([next.plan.added.length, onTable(next.rows).length]).toEqual([1, 29]);
    expect(next.shown).toMatchObject({ count: 29, about: false, clumps: 0 });
  }, 60_000);

  it('two known ones that touch now: shown as those two while they lie in their places, else as a spot to spread apart', () => {
    SEG.rims = false;
    for (const [before, clear] of [
      [102, true],
      [128, false],
    ] as Array<[number, boolean]>) {
      const known = add([], table({ 7: [X + before, Y] })).rows;
      expect(known).toHaveLength(29);
      const next = add(known, table({ 7: [X + AGAINST, Y] }, [20, -15]));
      expect(at(next.r, X + 20, Y - 15)).toEqual(['touching 2']);
      expect([next.plan.added.length, onTable(next.rows).length], `${before}`).toEqual([0, 29]);
      expect(next.plan.spots, `${before}`).toMatchObject([{ rest: 0, clear }]);
      expect(next.plan.spots[0]!.known).toHaveLength(2);
      expect(next.shown, `${before}`).toMatchObject({ count: 29, about: !clear, clumps: clear ? 0 : 1, inClumps: clear ? 0 : 2 });
    }
  }, 60_000);
});
