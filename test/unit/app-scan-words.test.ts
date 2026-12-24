/**
 * The finished-puzzle note on the Scan screen (src/app/screens/Scan.tsx): what the owner can act on (the
 * saved empty spots, the loose pieces beside the puzzle) comes right after the count, before the long
 * list of gaps, because a small screen shows only the note's first lines (review 2026-11-10). The screen
 * module reads the address, the window and the document when imported, so those are stubbed first.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FinishedCheck } from '../../src/shared/apis';

let m: typeof import('../../src/app/screens/Scan');

beforeAll(async () => {
  vi.stubGlobal('location', { hash: '#/' });
  vi.stubGlobal('addEventListener', () => {});
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' });
  m = await import('../../src/app/screens/Scan');
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const gaps: Array<[number, number]> = [
  [23, 0],
  [24, 0],
  [25, 0],
  [26, 0],
  [27, 0],
  [23, 1],
  [24, 1],
];
const fin = (o: Partial<FinishedCheck> = {}): FinishedCheck => ({
  thumb: null,
  cols: 28,
  rows: 36,
  colsExact: 28.02,
  rowsExact: 35.97,
  seamStrength: 0.4,
  gaps,
  gapSides: gaps.map(() => ''),
  gapsPreview: gaps.map(() => [0, 0] as [number, number]),
  cornersPreview: [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ],
  ...o,
});
const project = (box: boolean, saved = gaps.length) => ({
  grid: { cols: 28, rows: 36, source: 'suggested' as const },
  pieceCount: 1000,
  box: box ? ({} as never) : null,
  openSpots: saved ? ({ gaps: gaps.slice(0, saved) } as never) : undefined,
});

describe('the finished-puzzle note', () => {
  it('nearly finished, box picture added: count, match, what to do next, then the gaps', () => {
    const lines = m.finishedLines(fin({ loose: 9 }), project(true));
    expect(lines).toEqual([
      'Finished puzzle: 28 across × 36 down = 1,008 pieces, counted from the seams.',
      'That matches your puzzle (28 × 36).',
      "Saved: your leftover pieces will now be matched only to these 7 empty spots, one piece per spot. Scan the leftover pieces (or open Pieces on the puzzle's page).",
      'About 9 loose pieces lie next to the puzzle. They were not added: to add them, take a photo of them away from the puzzle.',
      '7 possible gaps (red squares on the last photo; counted from the top left): column 24, row 1; column 25, row 1; column 26, row 1; column 27, row 1; column 28, row 1; column 24, row 2; ….',
      'This photo is not added to your pieces.',
    ]);
  });

  it('no box picture yet, one loose piece: the same order', () => {
    const lines = m.finishedLines(fin({ loose: 1 }), project(false));
    expect(lines.slice(2, 5)).toEqual([
      'Saved these 7 empty spots: add the box picture and your leftover pieces will be matched only to them.',
      '1 loose piece lies next to the puzzle. It was not added: to add it, take a photo of it away from the puzzle.',
      expect.stringMatching(/^7 possible gaps/),
    ]);
  });

  it('no loose pieces, spots not saved: no lines for them', () => {
    const lines = m.finishedLines(fin({ loose: 0 }), project(true, 0));
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatch(/^7 possible gaps/);
    expect(lines[3]).toBe('This photo is not added to your pieces.');
  });

  it('finished with no gaps: the loose pieces before "No gaps found"', () => {
    const lines = m.finishedLines(fin({ gaps: [], gapSides: [], gapsPreview: [], loose: 3 }), project(true, 0));
    expect(lines.slice(2)).toEqual([
      'About 3 loose pieces lie next to the puzzle. They were not added: to add them, take a photo of them away from the puzzle.',
      'No gaps found: every spot has a piece.',
      'This photo is not added to your pieces.',
    ]);
  });

  it("spots like the table (a plain sky): the note says that the app can't tell, and the puzzle is not taken for complete (M10 part 10)", async () => {
    const none = { gaps: [], gapSides: [], gapsPreview: [] };
    expect(m.finishedLines(fin({ ...none, unsure: 12 }), project(true, 0)).slice(2)).toEqual([
      "12 spots have almost the colour of your table, like a plain sky: the app can't tell if a piece is missing there. Please look yourself.",
      'No other gaps found.',
      'This photo is not added to your pieces.',
    ]);
    expect(m.finishedLines(fin({ unsure: 1 }), project(true, 0))[2]).toMatch(/^1 spot has almost the colour of your table/);
    expect(m.puzzleComplete(fin(none))).toBe(true);
    expect(m.puzzleComplete(fin({ ...none, unsure: 1 }))).toBe(false);
    expect(m.puzzleComplete(fin())).toBe(false);
    // Not marked as finished, and earlier saved spots stay.
    const p = { id: 'x', openSpots: { gaps } } as never;
    expect(await m.saveOpenSpots(p, fin({ ...none, unsure: 1 }))).toBe(p);
  });

  it('pieces lying on the puzzle: its empty spots are not saved, and the note says why (review 2026-11-11)', async () => {
    const f = fin({ loose: 2, onPuzzle: 15 });
    expect(m.spotsComplete(f)).toBe(false);
    expect(m.spotsComplete(fin({ onPuzzle: m.OPEN_SPOTS_MAX_ON_PUZZLE }))).toBe(true);
    expect(m.spotsComplete(fin())).toBe(true);
    const lines = m.finishedLines(f, project(true));
    expect(lines.slice(1, 4)).toEqual([
      'That matches your puzzle (28 × 36).',
      "About 15 loose pieces lie on the puzzle, so the empty spots under them can't be seen: the empty spots were not saved and your progress is unchanged. Take the loose pieces off the puzzle and take another photo.",
      'About 2 loose pieces lie next to the puzzle. They were not added: to add them, take a photo of them away from the puzzle.',
    ]);
    expect(lines.join(' ')).not.toContain('Saved');
    // Nothing is written: the project comes back as it was.
    const p = { id: 'x', openSpots: null } as never;
    expect(await m.saveOpenSpots(p, { ...f, thumb: new Blob([new Uint8Array([1])]) })).toBe(p);
  });

  it('a piece in the holes of the puzzle: not saved either, however few lie on it (M10 part 11)', async () => {
    const f = fin({ onPuzzle: 1, inHoles: true });
    expect(m.spotsComplete(f)).toBe(false);
    expect(m.spotsComplete(fin({ onPuzzle: 0, inHoles: true }))).toBe(false);
    expect(m.spotsComplete(fin({ onPuzzle: 1, inHoles: false }))).toBe(true);
    const lines = m.finishedLines(f, project(true));
    expect(lines[2]).toBe(
      "One or more loose pieces lie in the holes of the puzzle, so the empty spots under them can't be seen: the empty spots were not saved and your progress is unchanged. Take the loose pieces off the puzzle and take another photo.",
    );
    expect(lines.join(' ')).not.toContain('Saved');
    // With more on it the number says more.
    expect(m.finishedLines(fin({ onPuzzle: 15, inHoles: true }), project(true))[2]).toMatch(/^About 15 loose pieces lie on the puzzle/);
    const p = { id: 'x', openSpots: null } as never;
    expect(await m.saveOpenSpots(p, { ...f, thumb: new Blob([new Uint8Array([1])]) })).toBe(p);
  });

  it("more spots that it can't tell than gaps, as in a whole sky: the gaps are not saved as all of them (M10 part 11)", async () => {
    expect(m.spotsComplete(fin({ unsure: m.UNSURE_FEW }))).toBe(true);
    expect(m.spotsComplete(fin({ gaps: gaps.slice(0, 1), unsure: m.UNSURE_FEW + 1 }))).toBe(false);
    expect(m.spotsComplete(fin({ gaps: Array.from({ length: 156 }, () => gaps[0]!), unsure: 7 }))).toBe(true);
    const f = fin({ unsure: 155 });
    const lines = m.finishedLines(f, project(true));
    expect(lines[2]).toBe(
      "155 spots have almost the colour of your table, like a plain sky: the app can't tell if a piece is missing there. Please look yourself. As there are so many, the empty spots were not saved and your progress is unchanged.",
    );
    expect(lines.join(' ')).not.toContain('Saved');
    expect(lines.join(' ')).not.toContain('loose pieces lie');
    const p = { id: 'x', openSpots: null } as never;
    expect(await m.saveOpenSpots(p, { ...f, thumb: new Blob([new Uint8Array([1])]) })).toBe(p);
  });

  it("the spots where the app can't tell are marked on the photo, but not a whole sky of them (M10 part 11)", () => {
    const corners: Array<[number, number]> = [
      [0, 0],
      [280, 0],
      [280, 360],
      [0, 360],
    ];
    const at = (n: number) => Array.from({ length: n }, (_, i): [number, number] => [5 + 10 * (i % 28), 5 + 10 * Math.floor(i / 28)]);
    const seen = (n: number) =>
      fin({ gaps: gaps.slice(0, 1), gapSides: [''], gapsPreview: [[235, 5]], unsure: n, unsurePreview: at(n), cornersPreview: corners });
    const flags = (n: number) => m.finishedOutlines(seen(n)).map((o) => o.flag);
    expect(flags(2)).toEqual(['finished', 'maybe', 'maybe', 'gap']);
    // A square round the spot, a little smaller than a piece.
    expect(m.finishedOutlines(seen(2))[2]!.points).toEqual([10.5, 0.5, 19.5, 0.5, 19.5, 9.5, 10.5, 9.5]);
    expect(m.finishedLines(seen(2), project(true, 0))[2]).toMatch(/Please look yourself \(dashed yellow squares on the last photo\)\.$/);
    expect(m.finishedLines(seen(1), project(true, 0))[2]).toMatch(/Please look yourself \(dashed yellow square on the last photo\)\.$/);
    expect(flags(m.UNSURE_SHOWN)).toHaveLength(m.UNSURE_SHOWN + 2);
    expect(flags(m.UNSURE_SHOWN + 1)).toEqual(['finished', 'gap']);
    expect(m.finishedLines(seen(m.UNSURE_SHOWN + 1), project(true, 0))[2]).toMatch(/Please look yourself\. As there are so many/);
  });

  it('a different grid: the advice stays right after the count', () => {
    const lines = m.finishedLines(fin({ cols: 27, loose: 2 }), { ...project(true), openSpots: undefined });
    expect(lines[1]).toBe('Your puzzle is set to 28 × 36, so nothing was saved from this photo: check the grid, or take the photo again from straight above.');
    expect(lines[2]).toMatch(/^About 2 loose pieces/);
    // And it isn't called complete: a row of it wasn't seen.
    const none = m.finishedLines(fin({ cols: 27, gaps: [], gapSides: [], gapsPreview: [] }), project(true));
    expect(none.join(' ')).not.toMatch(/No gaps found|No other gaps/);
  });

  it('a different grid with earlier saved spots of the same number: no "Saved" line (nothing is saved from it)', () => {
    const lines = m.finishedLines(fin({ cols: 18, rows: 55 }), project(true));
    expect(lines[1]).toMatch(/^Your puzzle is set to 28 × 36, so nothing was saved/);
    expect(lines.some((l) => l.startsWith('Saved'))).toBe(false);
  });

  it('the grid check: either way round, and true with no grid set', () => {
    expect(m.gridMatches({ cols: 28, rows: 36 }, { cols: 28, rows: 36 })).toBe(true);
    expect(m.gridMatches({ cols: 28, rows: 36 }, { cols: 36, rows: 28 })).toBe(true);
    expect(m.gridMatches({ cols: 28, rows: 36 }, { cols: 18, rows: 55 })).toBe(false);
    expect(m.gridMatches({ cols: 28, rows: 36 }, { cols: 27, rows: 36 })).toBe(false);
    expect(m.gridMatches(null, { cols: 18, rows: 55 })).toBe(true);
  });
});
