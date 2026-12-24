/**
 * The whole scan of a photo (src/cv/scanMarkerless.ts) with the second look for pale pieces (M10 part 4), on drawn tables: when it
 * runs, and the scale of a photo that shows pale pieces only. The rules themselves: cv-surfaces.test.ts; the owner's photos:
 * cv-real-counts.test.ts (on their Mac only).
 */
import { describe, expect, it } from 'vitest';
import type { FoundPiece } from '../../src/cv/pieceFinder';
import { measureScale, scanMarkerless, WEAK_SCALE, type PieceRowLike, type PrePassMemo } from '../../src/cv/scanMarkerless';
import { getCv, type Cv } from '../helpers/cv';
import { resizeBuffer } from '../helpers/images';
import { DARK, drawTable, inOutline, piece, pieceShape, PINK, rect, shadowsAndLamps, type Point, type Rgb, type Thing } from '../helpers/drawnTable';

/** 30 pieces, not quite in line; drawn at 4.4 px/mm for 18.6 mm cells. */
const AT: Point[] = [0, 1, 2, 3, 4].flatMap((j) =>
  [0, 1, 2, 3, 4, 5].map((i): Point => [170 + i * 240 + 17 * ((j * 3 + i * 5) % 5), 140 + j * 225 + 13 * ((j * 2 + i * 3) % 7)]),
);
const TRUE_SCALE = 4.4;
const table = (colour: (i: number) => Rgb) => drawTable(AT.map((p, i) => piece(p, colour(i))));
const scan = (cv: Cv, img: ReturnType<typeof drawTable>, ppmHint: number, prePass?: PrePassMemo) =>
  scanMarkerless(cv, img, { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview', table: null, ppmHint, prePass });
const single = (pieces: FoundPiece[], at = AT) =>
  at.filter(([x, y]) => pieces.some((p) => !p.flags.cut && !p.flags.clump && inOutline(p.outlineImg, x, y))).length;

describe('scanMarkerless with the second look', () => {
  it('adds the pieces only their edges show, once, and hands over a plain result', async () => {
    // Three hands' shadows and a lamp: the first look alone finds 23 of the 26.
    const { img, at } = shadowsAndLamps(0);
    const r = scan(await getCv(), img, TRUE_SCALE);
    expect(single(r.pieces, at)).toBe(26);
    // One outline more, on a bit of shadow; the second look adds none.
    expect(r.pieces.length).toBeLessThanOrEqual(27);
    expect(r.pieces.filter((p) => p.byEdge && !at.some(([x, y]) => inOutline(p.outlineImg, x, y)))).toHaveLength(0);
    // (Found by their edges, or by their rims in the shadows: M10 part 9.)
    expect(r.pieces.filter((p) => p.byEdge || p.byRim).length).toBeGreaterThanOrEqual(3);
    expect(r.paleScale).toBe(false);
    // It goes from the worker to the page: no function may be left in it.
    expect(() => structuredClone(r)).not.toThrow();
  }, 60_000);

  it('finds pale pieces between dark ones from any starting scale', async () => {
    const cv = await getCv();
    const img = table((i) => (i % 2 ? [205, 189, 182] : DARK));
    for (const start of [4.4, 3.5, 2.8]) {
      const r = scan(cv, img, start);
      expect(single(r.pieces), `from ${start}`).toBe(30);
      expect(r.pieces, `from ${start}`).toHaveLength(30);
      expect(Math.abs(r.pxPerMm! / TRUE_SCALE - 1), `from ${start}`).toBeLessThan(0.03);
    }
  }, 60_000);
});

describe('the "?" and the empty spots (M10 part 5)', () => {
  const PALE: Rgb = [212, 194, 190];
  const colour = (i: number) => (i % 2 ? PALE : DARK);
  // With a soft cut line and shadow the outlines are right to about a pixel, far from any "?".
  const soft = { rim: { px: 1.5, dark: 0.85 }, shadow: { px: 2, dark: 0.85 } };
  const pieces = AT.map((p, i) => piece(p, colour(i), soft));

  it('pale pieces are marked pale, and nothing gets a "?" where all outlines are right', async () => {
    const r = scan(await getCv(), drawTable(pieces), TRUE_SCALE);
    expect(single(r.pieces)).toBe(30);
    const at = (i: number) => r.pieces.find((p) => inOutline(p.outlineImg, ...AT[i]!))!;
    AT.forEach((_, i) => expect(at(i).flags, `piece ${i}`).toEqual(i % 2 ? { pale: true, checked: true } : { checked: true }));
    expect(r.gone).toBeUndefined();
  }, 60_000);

  it('a thing much smaller than the pieces keeps its "?", however clear its outline is', async () => {
    const [x, y] = [(AT[14]![0] + AT[15]![0]) / 2, AT[14]![1]];
    const small: Thing = { ...piece([x, y], DARK, soft), ...pieceShape([x, y], 24) };
    const r = scan(await getCv(), drawTable([...pieces, small]), TRUE_SCALE);
    expect(r.pieces.find((p) => inOutline(p.outlineImg, x, y))!.flags).toEqual({ weak: true, part: true });
    expect(r.pieces.filter((p) => p.flags.weak)).toHaveLength(1);
  }, 60_000);

  it('known pieces taken away: their spots are seen empty, also from further away; those of pieces only not found are not', async () => {
    const cv = await getCv();
    const first = scan(cv, table(colour), TRUE_SCALE);
    const catalog = first.pieces.map((p, i): PieceRowLike => ({
      id: `n${i}`,
      table: { x: p.centreMm[0], y: p.centreMm[1] },
      areaMm2: p.areaMm2,
      sizeMm: p.sizeMm,
      colour: { meanLab: p.meanLab, hueHist: p.hueHist },
      status: 'table',
      outlineMm: p.outlineMm.map((v, k) => v - p.centreMm[k % 2]!),
    }));
    const id = (i: number) => catalog[first.pieces.findIndex((p) => inOutline(p.outlineImg, ...AT[i]!))]!.id;
    // Two pale ones and a dark one taken away, the camera moved a little; a book lies on a third pale one.
    const [dx, dy] = [40, -25];
    const rest = AT.map((p, i) => ({ p: [p[0] + dx, p[1] + dy] as Point, i })).filter(({ i }) => ![7, 16, 21].includes(i));
    const [bx, by] = [AT[13]![0] + dx, AT[13]![1] + dy];
    const img = drawTable([...rest.map(({ p, i }) => piece(p, colour(i))), { ...rect(bx - 60, by - 60, bx + 80, by + 60), rgb: [90, 60, 50] }]);
    for (const k of [1, 0.75]) {
      const photo = k < 1 ? resizeBuffer(cv, img, 4, img.width * k, img.height * k, cv.INTER_AREA) : img;
      const r = scanMarkerless(cv, photo, { catalog, pitchMm: 18.6, zoom: 1, kind: 'overview', table: null, ppmHint: k * TRUE_SCALE });
      expect(r.registered, `× ${k}`).toBe(true);
      expect(r.pxPerMm! / TRUE_SCALE, `× ${k}`).toBeCloseTo(k, 1);
      expect([...r.gone!].sort(), `× ${k}`).toEqual([id(7), id(16), id(21)].sort());
      expect(() => structuredClone(r)).not.toThrow();
    }
    // Of a piece without an outline nothing can be told.
    const bare = scanMarkerless(cv, img, {
      catalog: catalog.map(({ outlineMm, ...p }) => (p.id === id(7) ? p : { ...p, outlineMm })),
      pitchMm: 18.6,
      zoom: 1,
      kind: 'overview',
      table: null,
      ppmHint: TRUE_SCALE,
    });
    expect([...bare.gone!].sort()).toEqual([id(16), id(21)].sort());
  }, 60_000);

  it('pieces lying on a sheet of paper are not taken for checked: there a "?" only says that a piece is pale', async () => {
    const paper: Thing = { ...rect(60, 40, 1000, 700), rgb: [230, 230, 228], rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
    const r = scan(await getCv(), drawTable([paper, ...pieces]), TRUE_SCALE);
    const flags = (on: boolean) =>
      AT.flatMap(([x, y], i) => {
        const p = r.pieces.find((q) => inOutline(q.outlineImg, x, y));
        return (x < 1000 && y < 700) === on && p ? [{ pale: i % 2 === 1, ...p.flags }] : [];
      });
    expect(flags(false)).toHaveLength(18);
    expect(flags(false).every((f) => f.checked && !f.weak)).toBe(true);
    // Not all of those on the paper are found.
    expect(flags(true).length).toBeGreaterThanOrEqual(5);
    expect(flags(true).some((f) => f.pale && f.weak)).toBe(true);
    expect(flags(true).filter((f) => f.checked || Boolean(f.weak) !== f.pale)).toEqual([]);
  }, 60_000);
});

describe('the scale of a photo of pale pieces only', () => {
  const WHITE: Rgb = [225, 220, 216];

  it('comes from their outlines', async () => {
    const cv = await getCv();
    for (const colour of [() => WHITE, (i: number) => (i % 3 ? PINK : WHITE)]) {
      const r = scan(cv, table(colour), 3.5);
      expect(single(r.pieces)).toBe(30);
      expect(r.pieces).toHaveLength(30);
      expect(r.paleScale).toBe(true);
      expect(Math.abs(r.pxPerMm! / TRUE_SCALE - 1)).toBeLessThan(0.08);
    }
  }, 60_000);

  it('without one, bits much smaller than a piece are left out', async () => {
    const cv = await getCv();
    const bit = (at: Point, rgb: Rgb) => ({
      ...rect(at[0] - 23, at[1] - 23, at[0] + 23, at[1] + 23),
      rgb,
      rim: { px: 2, dark: 0.75 },
      shadow: { px: 3, dark: 0.7 },
    });
    const img = drawTable(AT.slice(0, 10).map((p, i) => bit(p, i % 2 ? WHITE : DARK)));
    const r = scan(cv, img, TRUE_SCALE, { value: null });
    expect(r.paleScale).toBe(false);
    expect(r.pieces.filter((p) => p.byEdge)).toHaveLength(0);
  }, 60_000);

  it('measureScale: only from many outlines of one size', () => {
    const outline = (side: number, i: number): FoundPiece => ({
      outlineImg: [],
      outlineMm: [],
      centreMm: [(i % 6) * 40, Math.floor(i / 6) * 40],
      angleDeg: 0,
      areaMm2: side * side,
      sizeMm: [side, side],
      meanLab: [80, 0, 0],
      hueHist: [0, 0, 0, 0, 0, 0, 0, 0],
      bboxImg: [0, 0, side, side],
      flags: { weak: true },
      score: 0.5,
    });
    const many = (n: number, side: number) => Array.from({ length: n }, (_, i) => outline(side, i));
    const least = WEAK_SCALE.minPieces;
    // Found 10 % too small at 4 px/mm: the scale is 10 % less.
    expect(measureScale(many(least, 0.9 * 18.6), 4, 18.6, 1, true)).toBeCloseTo(3.6, 2);
    expect(measureScale(many(least - 1, 0.9 * 18.6), 4, 18.6, 1, true)).toBeNull();
    // Weak outlines don't count in an ordinary photo.
    expect(measureScale(many(least, 0.9 * 18.6), 4, 18.6)).toBeNull();
    // Outlines of all sizes are something else than pieces.
    const mixed = [...many(least, 18.6), ...many(least, 18.6).map((p, i) => ({ ...p, areaMm2: p.areaMm2 * (i % 2 ? 2.2 : 0.4) }))];
    expect(measureScale(mixed, 4, 18.6, 1, true)).toBeNull();
  });
});
