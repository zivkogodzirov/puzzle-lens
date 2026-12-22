/**
 * The owner's real puzzle (The Kiss, 28 × 36) as the app sees it, from photos in
 * test/fixtures/real/ (kept out of git; tests skip when missing): the box picture (shot-9294), the
 * 21 holes of the nearly finished puzzle (IMG_9280) and the 21 loose pieces (IMG_9276), read and
 * placed among the holes the way the app does it.
 */
import { existsSync } from 'node:fs';
import { puzzleQuad, readAssembledGrid } from '../../src/cv/assembledGrid';
import { scanMarkerless } from '../../src/cv/scanMarkerless';
import { readShape, READ_OK, type ShapeRead } from '../../src/cv/shapeRead';
import { buildBoxGrid, extractPatch, patchStats, placePiece, spotStats, type BoxGrid, type PiecePatch } from '../../src/cv/placement';
import type { PlacementCache } from '../../src/project/placements';
import type { PieceRow, Vec2 } from '../../src/project/types';
import type { Cv } from '../../src/cv/loadCv';
import { decodeRgba, REAL_DIR } from './realFixtures';

export const KISS = { cols: 28, rows: 36 };

/** The 21 empty spots (column, row; 0-based). */
export const HOLES: Array<[number, number]> = [];
for (const r of [0, 1]) for (let c = 23; c <= 27; c++) HOLES.push([c, r]);
for (const r of [6, 7]) for (let c = 16; c <= 19; c++) HOLES.push([c, r]);
for (let c = 16; c <= 18; c++) HOLES.push([c, 8]);

/**
 * Where each numbered piece lies on IMG_9276 (px at 4032 on the longer side, the mean of its outline's points). #1 to #21 are
 * the scan order of M4 (#1 and #19 aren't pieces: something at the table's far side and a soft reflection by the coin). A piece
 * is known by its place, not by its turn in the scan, so a false outline more or less doesn't renumber the rest (M10 part 4:
 * #19 is no longer found, and #22 and #23, missed before at the photo's full size, are).
 */
const PLACE: Record<number, Vec2> = {
  1: [1772, 632],
  2: [1032, 1492],
  3: [614, 1501],
  4: [1331, 1724],
  5: [433, 1745],
  6: [732, 1902],
  7: [1059, 1894],
  8: [1361, 2089],
  9: [321, 2120],
  10: [1821, 2158],
  11: [735, 2236],
  12: [1580, 2358],
  13: [467, 2458],
  14: [1201, 2551],
  15: [819, 2724],
  16: [402, 2807],
  17: [1167, 2884],
  18: [1461, 2918],
  19: [2122, 2911],
  20: [690, 3120],
  21: [1105, 3261],
  22: [1559, 1860],
  23: [1078, 2199],
};
/** The number of the piece an outline of IMG_9276 belongs to (photo px, at any size of the photo); null when none lies there. */
export function kissNumber(outline: number[], photo: { width: number; height: number }): number | null {
  const s = 4032 / Math.max(photo.width, photo.height);
  let x = 0;
  let y = 0;
  for (let i = 0; i < outline.length; i += 2) {
    x += (2 * s * outline[i]!) / outline.length;
    y += (2 * s * outline[i + 1]!) / outline.length;
  }
  for (const [k, [px, py]] of Object.entries(PLACE)) if (Math.hypot(px - x, py - y) < 60) return Number(k);
  return null;
}

/**
 * Truth from M4 (piece # → its spot), worked out from knob shapes and the finished puzzle. #9 and #18 look alike and fit
 * either spot.
 */
export const TRUTH: Record<number, [number, number]> = {
  2: [16, 7],
  3: [16, 8],
  4: [18, 6],
  5: [19, 7],
  6: [17, 8],
  7: [16, 6],
  8: [25, 0],
  9: [24, 1],
  10: [26, 0],
  11: [26, 1],
  12: [27, 0],
  13: [27, 1],
  14: [25, 1],
  15: [18, 7],
  16: [18, 8],
  17: [17, 7],
  18: [23, 1],
  20: [24, 0],
  21: [17, 6],
  // The last two holes (M10 part 4): #23 has the flat side the top row needs, #22 has none.
  22: [19, 6],
  23: [23, 0],
};
/** Pieces that can swap spots. */
export const ALIKE: Array<[number, number]> = [[9, 18]];

export const HAS_KISS = ['shot-9294.jpeg', 'IMG_9280.jpeg', 'IMG_9276.jpeg'].every((f) => existsSync(REAL_DIR + f));

export interface KissPiece {
  /** Its number (see PLACE); an outline where no numbered piece lies gets one from 101 up. */
  k: number;
  rd: ShapeRead;
  patch: PiecePatch;
  flats: boolean[];
  sure: boolean;
  sides: string;
  conf: number[];
}

export interface Kiss {
  box: BoxGrid;
  pieces: KissPiece[];
  colour: { from: NonNullable<ReturnType<typeof patchStats>>; to: NonNullable<ReturnType<typeof spotStats>> };
  /** The holes' sides as read from IMG_9280 (same order as HOLES). */
  spotSides: string[];
  /** Placements among the holes, as the app caches them. */
  cache: PlacementCache;
  /** The pieces as the app stores them (id = String(k)). */
  rows: PieceRow[];
}

export async function loadKiss(cv: Cv): Promise<Kiss> {
  const BW = 1120;
  const BH = 1569;
  const shot = await decodeRgba(REAL_DIR + 'shot-9294.jpeg');
  const boxA = new Uint8Array(BW * BH * 4);
  for (let y = 0; y < BH; y++) boxA.set(shot.data.subarray((1059 + y) * shot.stride + 400, (1059 + y) * shot.stride + 400 + BW * 4), y * BW * 4);
  const box = buildBoxGrid({ data: boxA, width: BW, height: BH, stride: BW * 4 }, KISS.cols, KISS.rows);
  const holes = await decodeRgba(REAL_DIR + 'IMG_9280.jpeg');
  const rh = scanMarkerless(cv, holes, { catalog: [], zoom: 1, kind: 'overview', table: null });
  const reg = rh.regions.filter((g) => g.kind === 'assembled').sort((a, b) => b.areaMm2 - a.areaMm2)[0]!;
  const g = readAssembledGrid(cv, holes, puzzleQuad(cv, holes, reg.outlineImg)!, { pieceCount: 1000, grid: KISS })!;
  const sideOf = new Map(g.gaps.map(([c, r], k) => [`${c},${r}`, g.gapSides[k]!]));
  const spotSides = HOLES.map(([c, r]) => sideOf.get(`${c},${r}`) ?? '????');
  const img = await decodeRgba(REAL_DIR + 'IMG_9276.jpeg');
  const r = scanMarkerless(cv, img, { catalog: [], zoom: 1, kind: 'overview', table: null });
  const ppm = r.pxPerMm ?? 4;
  const pieces: KissPiece[] = [];
  for (const p of r.pieces) {
    if (p.flags.cut || p.flags.clump) continue;
    const rd = readShape(
      p.outlineImg.map((v) => v / ppm),
      null,
    );
    if (!rd) continue;
    const patch = extractPatch(
      img,
      rd.corners.map(([x, y]) => [x * ppm, y * ppm] as Vec2),
      p.outlineImg,
    );
    if (!patch) continue;
    pieces.push({
      k: kissNumber(p.outlineImg, img) ?? 101 + pieces.length,
      rd,
      patch,
      flats: rd.sides.map((s) => s.kind === 'flat'),
      sure: Boolean(rd.kind) && rd.quality >= READ_OK,
      sides: rd.sides.map((s) => (s.kind === 'unsure' ? 'u' : s.kind[0])).join(''),
      conf: rd.sides.map((s) => s.conf),
    });
  }
  const colour = { from: patchStats(pieces.map((p) => p.patch))!, to: spotStats(box, HOLES)! };
  const inH = new Set(HOLES.map(([c, rr]) => rr * KISS.cols + c));
  const byPiece: PlacementCache['byPiece'] = {};
  for (const p of pieces)
    byPiece[String(p.k)] = {
      ts: 1,
      placement: placePiece(box, p.patch, { flats: p.flats, flatsSure: p.sure, colour, only: (c, rr) => inH.has(rr * KISS.cols + c), full: true }),
    };
  const cache: PlacementCache = { boxKey: 'k', colour: null, open: { cells: HOLES, sides: spotSides, turn: 0, fit: 1, runnerUp: 0 } as never, byPiece };
  const rows = pieces.map(
    (p) =>
      ({
        id: String(p.k),
        projectId: 'p',
        status: 'table',
        patch: { blobId: '', flats: p.flats, sure: p.sure, ts: 1, sides: p.sides, sideConf: p.conf },
      }) as unknown as PieceRow,
  );
  return { box, pieces, colour, spotSides, cache, rows };
}
