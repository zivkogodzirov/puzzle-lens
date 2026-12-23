/** Outlines on the table (src/geo/outlines.ts): how much two of them overlap, and how many pieces a spot where pieces touch still holds. */
import { describe, expect, it } from 'vitest';
import { inPoly, outlineOverlap, polyArea, restIn } from '../../src/geo/outlines';

const box = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y1, x0, y1];
const known = (...o: number[][]) => o.map((outline) => ({ outline, area: polyArea(outline) }));

describe('outlines on the table', () => {
  it('area, whichever way round, and a point inside', () => {
    const o = box(0, 0, 20, 30);
    expect([polyArea(o), polyArea([0, 0, 0, 30, 20, 30, 20, 0])]).toEqual([600, 600]);
    expect([inPoly(o, 10, 10), inPoly(o, 21, 10), inPoly(o, 10, -1)]).toEqual([true, false, false]);
  });

  it('overlap: the share of the smaller one', () => {
    const o = box(0, 0, 20, 20);
    expect(outlineOverlap(o, o)).toBeCloseTo(1, 2);
    expect(outlineOverlap(o, box(10, 0, 30, 20))).toBeCloseTo(0.5, 2);
    expect(outlineOverlap(o, box(-50, -50, 50, 50))).toBeCloseTo(1, 2);
    expect(outlineOverlap(o, box(20, 0, 40, 20))).toBe(0);
    expect(outlineOverlap(o, [0, 0, 1, 1])).toBe(0);
  });

  it('a spot holds as many as its size says, less the known ones, and only where there is room for one more', () => {
    const [a, b] = [box(0, 0, 20, 20), box(20, 0, 40, 20)];
    expect(restIn(box(0, 0, 60, 20), 3, [], 400)).toBe(3);
    expect(restIn(box(0, 0, 40, 20), 2, known(a, b), 400)).toBe(0);
    expect(restIn(box(0, 0, 60, 20), 3, known(a, b), 400)).toBe(1);
    expect(restIn(box(0, 0, 80, 20), 4, known(a, b), 400)).toBe(2);
    // At least one where there is room for it, whatever the size said.
    expect(restIn(box(0, 0, 60, 20), 2, known(a, b), 400)).toBe(1);
    // The rim of a loose outline is no room, nor is the gap that a known one left when it was moved a little.
    expect(restIn(box(-2, -2, 42, 22), 3, known(a, b), 400)).toBe(0);
    expect(restIn(box(8, 0, 48, 20), 2, known(a, b), 400)).toBe(0);
  });
});
