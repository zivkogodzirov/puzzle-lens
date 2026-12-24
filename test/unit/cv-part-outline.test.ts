/**
 * Outlines found only in part (src/cv/scanMarkerless.ts PART_OUTLINE): a single piece much smaller
 * than the photo's other single pieces is marked `part` and `weak`; its sides are not read.
 * And outlines found to be wrong (src/project/pieceFlags.ts): their sides don't tell the kind of piece.
 */
import { describe, expect, it } from 'vitest';
import { flagPartOutlines, PART_OUTLINE } from '../../src/cv/scanMarkerless';
import { readPiece } from '../../src/cv/readPiece';
import { pieceGroup } from '../../src/app/screens/puzzle/shared';
import type { PieceFlags, PieceRow } from '../../src/project/types';
import { generatePuzzle } from '../synth/index';

const piece = (areaMm2: number, flags: PieceFlags = {}) => ({ areaMm2, flags });

describe('flagPartOutlines', () => {
  const whole = Array.from({ length: 10 }, (_, i) => piece(280 + 4 * i));
  it('marks a single piece well under the median, and only that one', () => {
    const out = flagPartOutlines([...whole, piece(40), piece(0.65 * 290)]);
    expect(out.filter((p) => p.flags.part).map((p) => p.areaMm2)).toEqual([40]);
    expect(out.find((p) => p.areaMm2 === 40)!.flags).toEqual({ weak: true, part: true });
  });
  it('leaves clumps, cut and already-weak pieces alone', () => {
    const out = flagPartOutlines([...whole, piece(40, { clump: true }), piece(40, { cut: true }), piece(40, { weak: true })]);
    expect(out.some((p) => p.flags.part)).toBe(false);
  });
  it('needs enough single pieces for the median', () => {
    const few = whole.slice(0, PART_OUTLINE.minSingles - 2);
    expect(flagPartOutlines([...few, piece(40)]).some((p) => p.flags.part)).toBe(false);
  });
  it('a tilted photo: whole pieces at 0.68 of the median are not marked (IMG_9224)', () => {
    expect(flagPartOutlines([...whole, piece(0.68 * 298)]).some((p) => p.flags.part)).toBe(false);
  });
  it('…nor smaller ones still where all pieces are that small, but one that is small beside them (M10 part 9)', () => {
    // Far away (small y) a piece is half as big.
    const near = (_x: number, y: number) => (y < 1000 ? 150 : 300);
    const at = (areaMm2: number, y: number) => {
      const s = Math.sqrt(areaMm2);
      return { ...piece(areaMm2), outlineImg: [500, y, 500 + s, y, 500 + s, y + s, 500, y + s] };
    };
    const out = flagPartOutlines([...whole, at(140, 200), at(80, 300), at(140, 2000)], near);
    expect(out.filter((p) => p.flags.part).map((p) => p.areaMm2)).toEqual([80, 140]);
    expect(out.at(-1)!.flags).toEqual({ weak: true, part: true });
  });
});

describe('flagPartOutlines and pieces found by their edges alone (M10 part 4)', () => {
  it('leaves them out of the median, but marks a small one', () => {
    const whole = Array.from({ length: 10 }, (_, i) => piece(280 + 4 * i));
    const wide = Array.from({ length: 14 }, () => ({ ...piece(470), byEdge: true }));
    // 200 is well over 0.6 × 298, and under 0.6 × 470.
    const out = flagPartOutlines([...whole, ...wide, piece(200), { ...piece(100), byEdge: true }]);
    expect(out.filter((p) => p.flags.part).map((p) => p.areaMm2)).toEqual([100]);
  });
});

describe('readPiece of an outline found only in part', () => {
  it('keeps the picture, reads no sides', () => {
    const w = 120;
    const data = new Uint8ClampedArray(w * w * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 7) % 255));
    const photo = { data, width: w, height: w, stride: w * 4 };
    const sq: number[] = [];
    for (let t = 0; t < 40; t++) sq.push(30 + 1.5 * t, 30);
    for (let t = 0; t < 40; t++) sq.push(90, 30 + 1.5 * t);
    for (let t = 0; t < 40; t++) sq.push(90 - 1.5 * t, 90);
    for (let t = 0; t < 40; t++) sq.push(30, 90 - 1.5 * t);
    const full = readPiece(photo, { outlineImg: sq, flags: {} }, 3);
    const part = readPiece(photo, { outlineImg: sq, flags: { part: true } }, 3);
    expect(full).not.toBeNull();
    expect(part).not.toBeNull();
    expect(part!.sure).toBe(false);
    expect(part!.flats).toEqual([false, false, false, false]);
    expect(part!.sides).toBe('uuuu');
    expect(part!.sideConf).toEqual([0, 0, 0, 0]);
    expect(part!.fp).toEqual(full!.fp);
  });
});

describe('corner, edge or inside piece, from an outline with a "?"', () => {
  const PX = 6;
  const puzzle = generatePuzzle({ cols: 6, rows: 4, cellMm: [17.8, 19.4], seed: 21 });
  const [corner, edge, inside] = [0, 1, 7].map((i) => puzzle.pieces[i]!.outlineMm);
  const w = 260;
  const data = new Uint8ClampedArray(w * w * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 7) % 255));
  const photo = { data, width: w, height: w, stride: w * 4 };
  /** The outline in the photo, its middle at 130, 130. */
  const inPhoto = (o: number[]) => {
    const mid = [0, 1].map((k) => o.filter((_, i) => i % 2 === k).reduce((a, v) => a + v, 0) / (o.length / 2));
    return o.map((v, i) => 130 + PX * (v - mid[i % 2]!));
  };
  const read = (o: number[], flags: PieceFlags) => readPiece(photo, { outlineImg: inPhoto(o), flags }, PX)!;
  const group = (o: number[], flags: PieceFlags) => pieceGroup({ outlineMm: o, flags } as PieceRow, null);

  it('is not known when the outline was found to be wrong', () => {
    for (const flags of [
      { weak: true, checked: true },
      { weak: true, checked: true, pale: true },
      { weak: true, part: true },
    ])
      for (const o of [corner!, edge!, inside!]) {
        expect(read(o, flags).sure).toBe(false);
        expect(group(o, flags)).toBe('unsure');
      }
    // Most of its sides are right, so they still count for something.
    expect(read(edge!, { weak: true, checked: true }).sides).toBe(read(edge!, {}).sides);
  });

  it('is known when it is right, or when the "?" only says that the piece is pale', () => {
    for (const flags of [{}, { checked: true }, { checked: true, pale: true }, { weak: true }])
      for (const [o, kind, flats] of [
        [corner!, 'corner', 2],
        [edge!, 'edge', 1],
        [inside!, 'interior', 0],
      ] as const) {
        const r = read(o, flags);
        expect(r.sure).toBe(true);
        expect(r.flats.filter(Boolean)).toHaveLength(flats);
        expect(group(o, flags)).toBe(kind);
      }
  });
});
