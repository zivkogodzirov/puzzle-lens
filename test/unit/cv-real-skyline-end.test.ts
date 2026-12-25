/**
 * The end of the owner's skyline puzzle (their photos of 2026-11-18, M10 part 12): the finished puzzle with its big pale sky (IMG_9444), the same with
 * its last 15 holes, all in that sky (IMG_9441), and the 15 leftover pieces, white or nearly, in a cardboard box lid, photographed three times
 * from about twice as close as usual, with the phone's shadow over some (IMG_9440, 9442, 9443). Kept out of git like the other real photos
 * (test/fixtures/real); skipped when absent. The places below were checked by eye.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import { loosePiecesBeside, piecesOnPuzzle, scanFreePixels, type FreePixelsOptions } from '../../src/cv/scanFreePixels';
import { getCv, type Cv } from '../helpers/cv';
import { inOutline } from '../helpers/drawnTable';
import { resizeBuffer } from '../helpers/images';
import { decodeRgba, REAL_DIR } from '../helpers/realFixtures';

const has = (n: string) => existsSync(`${REAL_DIR}${n}.jpeg`);
const base: FreePixelsOptions = { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview', table: null, pieceCount: 1000, grid: { cols: 28, rows: 36 } };

/** The holes: column,row of the puzzle as it lies in the photo (0-based from the top left). */
const HOLES = ['1,10', '1,3', '1,30', '1,31', '1,32', '1,34', '1,6', '1,7', '1,9', '2,28', '2,31', '2,32', '2,4', '2,7', '2,8'];
/** The middle of each piece (px of the photo, 4032 on its longer side). */
const PIECES: Record<string, Array<[number, number]>> = {
  IMG_9440: [
    [677, 367],
    [841, 637],
    [645, 803],
    [1153, 885],
    [1750, 1018],
    [1275, 1126],
    [1404, 1261],
    [683, 1334],
    [2114, 1534],
    [1035, 1549],
    [1410, 1662],
    [684, 1729],
    [2387, 1764],
    [800, 1923],
    [1702, 1988],
  ],
  IMG_9442: [
    [1904, 944],
    [1479, 960],
    [980, 1048],
    [624, 1081],
    [1648, 1118],
    [460, 1201],
    [796, 1375],
    [1424, 1426],
    [1198, 1558],
    [1074, 1684],
    [702, 1722],
    [1326, 1994],
    [409, 2011],
    [829, 2377],
    [622, 2660],
  ],
  IMG_9443: [
    [2384, 261],
    [3260, 301],
    [3403, 482],
    [1744, 491],
    [2691, 587],
    [3072, 658],
    [2005, 707],
    [3424, 851],
    [2744, 921],
    [2866, 1097],
    [2397, 1219],
    [3005, 1312],
    [3511, 1404],
    [3359, 1594],
    [3528, 1869],
  ],
};

async function photo(cv: Cv, name: string): Promise<PixelBuffer> {
  const img = await decodeRgba(`${REAL_DIR}${name}.jpeg`);
  const s = 4032 / Math.max(img.width, img.height);
  return s >= 1 ? img : resizeBuffer(cv, img, 4, Math.round(img.width * s), Math.round(img.height * s), cv.INTER_AREA);
}

describe('the skyline puzzle with its real pale sky', () => {
  it.skipIf(!has('IMG_9441'))(
    'nearly finished: exactly its 15 holes, and nothing beside it but a coin and boxes',
    async () => {
      const cv = await getCv();
      const img = await photo(cv, 'IMG_9441');
      const { finished: f, looseFound } = scanFreePixels(cv, img, { ...base, ofPuzzle: true });
      expect([f!.cols, f!.rows, f!.unsure]).toEqual([28, 36, 0]);
      expect(f!.gaps.map(String).sort()).toEqual(HOLES);
      expect(loosePiecesBeside(looseFound!, f!)).toBe(0);
      expect(piecesOnPuzzle(img, looseFound!, f!)).toEqual({ pieces: 0, inHoles: false });
    },
    120_000,
  );

  it.skipIf(!has('IMG_9444'))(
    'finished: every spot has a piece, none that can’t be told, in a photo of the puzzle and in one taken to scan',
    async () => {
      const cv = await getCv();
      const img = await photo(cv, 'IMG_9444');
      for (const ofPuzzle of [true, false]) {
        const { finished: f } = scanFreePixels(cv, img, { ...base, ofPuzzle });
        expect(f && [f.cols, f.rows, f.gaps.length, f.unsure], String(ofPuzzle)).toEqual([28, 36, 0, 0]);
      }
    },
    240_000,
  );
});

describe('15 white pieces in a box lid, from close by', () => {
  it.each(Object.entries(PIECES).filter(([n]) => has(n)))(
    '%s: each of them on its own, and nothing else',
    async (name, places) => {
      const cv = await getCv();
      const { r, finished } = scanFreePixels(cv, await photo(cv, name), base);
      expect(finished).toBeNull();
      const found = r.pieces.filter((p) => !p.flags.cut);
      expect(places.map(([x, y]) => found.filter((p) => inOutline(p.outlineImg, x, y)).length)).toEqual(places.map(() => 1));
      expect(found).toHaveLength(places.length);
      expect(found.filter((p) => p.flags.clump)).toEqual([]);
    },
    240_000,
  );
});
