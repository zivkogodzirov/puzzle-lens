/**
 * The owner's nearly finished puzzle (IMG_9244, 2026-11-07: "The Kiss", 28 × 36, with many pieces
 * still out, loose pieces on the table, in the box lid and lying on the picture). Kept out of git
 * like the other real photos (test/fixtures/real); skipped when absent.
 *
 * Its seams repeat at 36.58 rows (the rows of a real puzzle differ a little in height), which used
 * to round to 28 × 37: nothing was saved and the note asked to check the grid. With the grid known
 * the seams are read at the grid's own count when they fit it clearly better (assembledGrid.ts,
 * gridCountFits). A different grid and a photo that cuts the puzzle off are still refused.
 *
 * 197 of its pieces are out: 161 holes can be seen on the photo, 36 lie under loose pieces. 157 are found
 * (M10 part 10; 88 before, when a darker or brighter light on the table hid them). As those under the loose
 * pieces can't be, they are not saved as the puzzle's empty spots (review 2026-11-11: the leftover pieces
 * would be matched only to them, and every other spot would count as filled); IMG_9280 and IMG_9281, with no
 * piece on them, save theirs (spotsComplete).
 *
 * M10 part 11: the four photos are read by the puzzle's net of seams, too, whatever its colours: so it is found with a big pale sky as well,
 * which passes for table (their upper half repainted here).
 */
import 'fake-indexeddb/auto';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { orientSpots, SPOT_THUMB_CELL, straightenQuad } from '../../src/cv/openSpots';
import { buildBoxGrid } from '../../src/cv/placement';
import { finishedPuzzle, piecesOnPuzzle, scanFreePixels } from '../../src/cv/scanFreePixels';
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import { applyH, fitHomography } from '../../src/geo/homography';
import type { Vec2 } from '../../src/project/types';
import { eraseAllData } from '../../src/db/db';
import { puzzleProgress } from '../../src/project/progress';
import { createProject, getBlob, updateProject } from '../../src/project/store';
import type { FinishedCheck } from '../../src/shared/apis';
import { getCv, type Cv } from '../helpers/cv';
import { cropBuffer, gaussianBlur, resizeBuffer } from '../helpers/images';
import { decodeRgba, REAL_DIR } from '../helpers/realFixtures';

const has = (n: string) => existsSync(`${REAL_DIR}${n}.jpeg`);
const PROJECT = { pitchMm: 18.6, zoom: 1, kind: 'overview' as const, table: null, pieceCount: 1000, grid: { cols: 28, rows: 36 }, catalog: [] };

/**
 * Every missing piece (row: columns; 0-based from the top left), each looked at on a crop of the straightened photo with the grid drawn
 * (2026-11-11 and 2026-12-24): the holes that show the table, all or much of them …
 */
const OPEN: Record<number, number[]> = {
  1: [9, 10, 11, 16],
  2: [2, 4, 11],
  3: [4, 11],
  4: [3, 4, 10, 20, 21, 22, 25],
  5: [4, 5, 7, 21, 22, 24, 25],
  6: [3, 4, 25],
  7: [3, 4, 5, 6, 21, 22, 23, 24, 25, 26],
  8: [21, 22, 23, 24, 25],
  11: [4, 25],
  12: [3, 4, 26],
  13: [4],
  14: [3, 4, 5, 22],
  15: [3, 4, 5],
  16: [3, 4, 5],
  17: [3, 5, 24],
  18: [3, 5, 24, 25, 26],
  19: [3, 5, 24, 25, 26],
  20: [3, 22, 24, 25, 26],
  21: [3, 22, 24, 25, 26],
  22: [3, 22, 24, 25, 26],
  23: [2, 3, 5, 21, 23, 24, 25, 26],
  24: [3, 5, 6, 21],
  25: [3, 20],
  26: [25, 26],
  27: [2, 3, 26],
  28: [1, 2, 3, 4, 5, 6, 24],
  29: [1, 2, 3, 4, 5, 6, 23, 24, 25],
  30: [2, 4, 22, 23, 24, 25, 26],
  31: [4, 22, 23, 24, 25, 26],
  32: [1, 2, 4, 5, 6, 23, 24, 25, 26],
  33: [2, 4, 5, 6, 7, 8, 24, 25, 26],
  34: [2, 3, 4, 5, 6, 7, 8, 11, 25, 26],
};
/** … and those that lie under loose pieces. */
const COVERED: Record<number, number[]> = {
  1: [5, 6, 7],
  2: [5, 6, 7, 8, 9, 10],
  3: [5, 6, 7, 8, 9, 10],
  4: [5, 6, 7, 8, 9, 23],
  5: [6, 8, 9, 23],
  6: [5, 6, 21, 22, 23, 24],
  30: [3],
  31: [2, 3],
  32: [3],
  33: [3],
};
const cells = (rows: Record<number, number[]>) => new Set(Object.entries(rows).flatMap(([r, cs]) => cs.map((c) => `${c},${r}`)));
const open = cells(OPEN);
const holes = new Set([...open, ...cells(COVERED)]);

async function photo(cv: Cv, name: string): Promise<PixelBuffer> {
  const img = await decodeRgba(`${REAL_DIR}${name}.jpeg`);
  const s = 4032 / Math.max(img.width, img.height);
  return s >= 1 ? img : resizeBuffer(cv, img, 4, Math.round(img.width * s), Math.round(img.height * s), cv.INTER_AREA);
}

let scan: typeof import('../../src/app/screens/Scan');

beforeAll(async () => {
  // The screen module reads the address, the window and the document when imported.
  vi.stubGlobal('location', { hash: '#/' });
  vi.stubGlobal('addEventListener', () => {});
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' });
  scan = await import('../../src/app/screens/Scan');
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe.skipIf(!has('IMG_9244'))('the nearly finished puzzle (IMG_9244)', () => {
  it('is read at its grid, 28 × 36, with nearly all of the 161 holes that can be seen, and no other; a different grid and a cut-off photo are refused', async () => {
    const cv = await getCv();
    const img = await photo(cv, 'IMG_9244');
    const { r, finished } = scanFreePixels(cv, img, PROJECT);
    expect(finished).not.toBeNull();
    const f = finished!;
    // The seams' own repeat says 36.6 rows: the even comb of 36 fits them, that of 37 doesn't.
    expect(f.rowsExact, 'the repeat count that used to round to 37').toBeGreaterThan(36.5);
    expect([f.cols, f.rows]).toEqual([28, 36]);
    expect(scan.gridMatches({ cols: 28, rows: 36 }, f)).toBe(true);
    const wrong = f.gaps.filter(([c, row]) => !holes.has(`${c},${row}`));
    expect(wrong, 'open spots not on a hole checked by eye').toEqual([]);
    expect(f.gaps.filter(([c, row]) => open.has(`${c},${row}`)).length, `of ${open.size} holes to be seen`).toBeGreaterThanOrEqual(150);

    // Another puzzle's grid one column more: not read at it (the comb of 29 fits worse), so the
    // count doesn't match and nothing would be saved.
    const other = finishedPuzzle(cv, img, r.regions, { pieceCount: 1000, grid: { cols: 29, rows: 36 } });
    expect(other && [other.cols, other.rows]).toEqual([28, 36]);
    expect(scan.gridMatches({ cols: 29, rows: 36 }, other!)).toBe(false);

    // The photo's bottom edge cuts off the puzzle's last row (photo 3250 px high: the bottom left
    // corner is out, the bottom right one 8 px in): not read as 28 × 36.
    const cut = cropBuffer(img, 4, 0, 0, img.width, 3250);
    const fc = scanFreePixels(cv, cut, PROJECT).finished;
    expect(fc === null || !scan.gridMatches({ cols: 28, rows: 36 }, fc), fc ? `${fc.cols} × ${fc.rows}` : '').toBe(true);
  }, 600_000);

  it('with pieces lying on it, its open spots are not saved; from a photo without them they would be, turned onto the box picture as they are', async () => {
    const cv = await getCv();
    const img = await photo(cv, 'IMG_9244');
    const { r, finished, looseFound } = scanFreePixels(cv, img, PROJECT);
    const f = finished!;
    // As the reader worker counts them.
    const { pieces: onPuzzle, inHoles } = piecesOnPuzzle(img, looseFound ?? (r.registered ? r.pieces : (r.unplaced ?? [])), f);
    expect(onPuzzle).toBeGreaterThan(scan.OPEN_SPOTS_MAX_ON_PUZZLE);
    // Most of them lie in its holes.
    expect(inHoles).toBe(true);
    // As the reader worker makes the thumbnail (straightened, SPOT_THUMB_CELL px per cell).
    const thumb = straightenQuad(img, f.cornersPx as Array<[number, number]>, f.cols * SPOT_THUMB_CELL, f.rows * SPOT_THUMB_CELL);
    const fin: FinishedCheck = {
      thumb: new Blob([new Uint8Array([1, 2, 3])]),
      cols: f.cols,
      rows: f.rows,
      colsExact: f.colsExact,
      rowsExact: f.rowsExact,
      seamStrength: f.seamStrength,
      gaps: f.gaps,
      gapSides: f.gapSides,
      gapsPreview: f.gapsPx,
      cornersPreview: f.cornersPx as Array<[number, number]>,
      onPuzzle,
      inHoles,
    };
    await eraseAllData();
    let project = await createProject({ name: 'The Kiss', pieceCount: 1000 });
    project = await updateProject(project.id, { grid: { cols: 28, rows: 36, source: 'suggested' } });
    const kept = await scan.saveOpenSpots(project, fin);
    expect(kept.openSpots ?? null).toBeNull();
    const lines = scan.finishedLines(fin, kept);
    expect(lines.join(' ')).toContain(`About ${onPuzzle} loose pieces lie on the puzzle, so the empty spots under them can't be seen`);
    expect(lines.join(' ')).not.toContain('Saved');

    // The same spots from a photo with no piece on the puzzle are saved.
    const saved = await scan.saveOpenSpots(project, { ...fin, onPuzzle: 0, inHoles: false });
    expect(saved.openSpots).toMatchObject({ cols: 28, rows: 36, gaps: f.gaps, gapSides: f.gapSides });
    expect(await getBlob(saved.openSpots!.thumbBlobId)).toBeDefined();
    expect(scan.finishedLines({ ...fin, onPuzzle: 0, inHoles: false }, saved)).toContain(
      `Saved these ${f.gaps.length} empty spots: add the box picture and your leftover pieces will be matched only to them.`,
    );

    // Turned onto the box picture (the owner's, from a screenshot of the app) as placement does it:
    // the photo is the right way up.
    if (has('shot-9294')) {
      const s = await decodeRgba(`${REAL_DIR}shot-9294.jpeg`);
      const BW = 1120;
      const BH = 1569;
      const boxPx = new Uint8Array(BW * BH * 4);
      for (let y = 0; y < BH; y++) boxPx.set(s.data.subarray((1059 + y) * s.stride + 100 * 4, (1059 + y) * s.stride + (100 + BW) * 4), y * BW * 4);
      const box = buildBoxGrid({ data: boxPx, width: BW, height: BH, stride: BW * 4 }, 28, 36);
      const o = orientSpots(box, thumb, 28, 36, saved.openSpots!.gaps, saved.openSpots!.gapSides)!;
      expect(o.turn).toBe(0);
      const key = (a: [number, number]) => a[1] * 100 + a[0];
      expect([...o.cells].sort((a, b) => key(a) - key(b))).toEqual([...f.gaps].sort((a, b) => key(a) - key(b)));
      expect(o.fit, `fit ${o.fit.toFixed(2)} vs ${o.runnerUp.toFixed(2)}`).toBeGreaterThan(o.runnerUp + 0.2);
      // The progress page: every spot but the open ones is in.
      const p = puzzleProgress({ grid: { cols: 28, rows: 36 }, pieces: [], shown: new Map(), open: o.cells, taken: new Set() });
      expect([p.cells, p.done, p.toFind]).toEqual([1008, 1008 - f.gaps.length, f.gaps.length]);
    }
  }, 600_000);
});

describe.skipIf(!has('IMG_9280') || !has('IMG_9281'))('finished puzzles with no piece lying on them (IMG_9280, IMG_9281)', () => {
  it('keep saving their open spots (review 2026-11-11)', async () => {
    const cv = await getCv();
    for (const n of ['IMG_9280', 'IMG_9281']) {
      const img = await photo(cv, n);
      const { r, finished, looseFound } = scanFreePixels(cv, img, PROJECT);
      expect(finished, n).not.toBeNull();
      expect(finished!.gaps.length, n).toBeGreaterThan(0);
      const on = piecesOnPuzzle(img, looseFound ?? (r.registered ? r.pieces : (r.unplaced ?? [])), finished!);
      expect(scan.spotsComplete({ onPuzzle: on.pieces, inHoles: on.inHoles }), `${n}: ${JSON.stringify(on)} on the puzzle`).toBe(true);
    }
  }, 600_000);
});

/** The photo with the puzzle's upper half repainted as a pale sky, in the colour of the table: its seams, its light and its holes stay. */
function withSky(cv: Cv, img: PixelBuffer, corners: Vec2[], gaps: Array<[number, number]>): PixelBuffer {
  const toGrid = fitHomography(corners, [
    [0, 0],
    [28, 0],
    [28, 36],
    [0, 36],
  ])!;
  const luma = (b: PixelBuffer, k: number) => 0.299 * b.data[k]! + 0.587 * b.data[k + 1]! + 0.114 * b.data[k + 2]!;
  const soft = gaussianBlur(cv, img, 4, Math.hypot(corners[1]![0] - corners[0]![0], corners[1]![1] - corners[0]![1]) / 28 / 6);
  const empty = new Set(gaps.map(String));
  const data = new Uint8Array(img.data);
  // The table left and right of the puzzle, by height.
  const toPhoto = fitHomography(
    [
      [0, 0],
      [28, 0],
      [28, 36],
      [0, 36],
    ],
    corners,
  )!;
  const table = Array.from({ length: 19 }, (_, v) =>
    [-0.4, 28.4].map((u) => {
      const [x, y] = applyH(toPhoto, [u, v]).map(Math.round) as Vec2;
      const k = Math.max(0, Math.min(img.height - 1, y)) * img.stride + 4 * Math.max(0, Math.min(img.width - 1, x));
      return [0, 1, 2].map((c) => soft.data[k + c]!);
    }),
  );
  const usual = [0, 1, 2].map(
    (c) =>
      table
        .flat()
        .map((q) => q[c]!)
        .sort((a, b) => a - b)[19]!,
  );
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < img.width; x++) {
      const [u, v] = applyH(toGrid, [x, y]);
      if (u < 0 || u >= 28 || v < 0 || v >= 18 || empty.has(`${Math.floor(u)},${Math.floor(v)}`)) continue;
      const k = y * img.stride + 4 * x;
      // What is much darker than round it is a seam and stays; of the print's own light and dark a tenth.
      const r = Math.min(1.1, luma(img, k) / Math.max(8, luma(soft, y * soft.stride + 4 * x)));
      const f = r < 0.9 ? r : 1 + 0.1 * (r - 1);
      for (let c = 0; c < 3; c++) data[k + c] = Math.max(0, Math.min(255, usual[c]! * f));
    }
  return { data, width: img.width, height: img.height, stride: img.stride };
}

describe('the finished puzzle found by its seams (M10 part 11)', () => {
  const asPuzzle = { pieceCount: 1000, grid: { cols: 28, rows: 36 }, ofPuzzle: true };
  for (const [name, missing] of [
    ['IMG_9244', 161],
    ['IMG_9272', 0],
    ['IMG_9280', 21],
    ['IMG_9281', 21],
  ] as const)
    it.skipIf(!has(name))(
      `${name}: as it is, and with a pale sky in the colour of the table`,
      async () => {
        const cv = await getCv();
        const img = await photo(cv, name);
        const f = finishedPuzzle(cv, img, [], asPuzzle)!;
        expect(f).not.toBeNull();
        expect([f.cols, f.rows]).toEqual([28, 36]);
        const right = (gaps: Array<[number, number]>, atLeast: number) => {
          if (name !== 'IMG_9244') return expect(gaps.length).toBe(missing);
          expect(gaps.filter((q) => !holes.has(String(q)))).toEqual([]);
          return expect(gaps.length).toBeGreaterThanOrEqual(atLeast);
        };
        right(f.gaps, 150);
        const all: Array<[number, number]> = name === 'IMG_9244' ? [...holes].map((q) => q.split(',').map(Number) as [number, number]) : f.gaps;
        const sky = withSky(cv, img, f.cornersPx, all);
        const g = finishedPuzzle(cv, sky, [], asPuzzle)!;
        expect(g).not.toBeNull();
        expect([g.cols, g.rows]).toEqual([28, 36]);
        // (Some of the holes in it can't be told from its pieces.)
        right(g.gaps, 135);
        // The corners are the same within a third of a piece.
        const piece = Math.hypot(f.cornersPx[1]![0] - f.cornersPx[0]![0], f.cornersPx[1]![1] - f.cornersPx[0]![1]) / 28;
        expect(Math.max(...g.cornersPx.map(([x, y], i) => Math.hypot(x - f.cornersPx[i]![0], y - f.cornersPx[i]![1])))).toBeLessThan(piece / 3);
      },
      600_000,
    );
});
