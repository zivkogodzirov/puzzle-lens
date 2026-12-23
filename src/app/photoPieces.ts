/**
 * What a photo shows once its pieces are on the list (M10 part 6): the pieces outlined one by one, and the spots where pieces touch that
 * the app can't tell apart. The outlines on the photo (components/ScanMaps.tsx PhotoResult) and the counts on the result card
 * (scanResult.ts) are both made from it, so they say the same.
 */
import { applyH, invertH } from '../geo/homography';
import type { MergePlan } from '../project/catalog';
import { piecesIn } from '../project/pieceFlags';
import type { Mat3, PieceFlags, PieceRow } from '../project/types';

export interface ShownPiece {
  /** Whose outline it is: one found in the photo (its index), or a known piece's own. */
  outline: number | PieceRow;
  flag: 'ok' | 'weak' | 'clump';
  /** Only partly outlined. */
  part: boolean;
  /** How many pieces it counts for: none when the photo's edge cuts it off (it isn't on the list). */
  holds: number;
}

/**
 * Touching pieces that are all known one by one are shown as those pieces, not as a spot to spread apart, and a part of such a spot that may
 * be a known piece or not (`unsure`) belongs to the spot. What the photo's edge cuts off isn't used, so nothing there is marked: touching
 * things (the table's edge, the box) and an outline with a "?" aren't shown at all.
 * `spots` and `rows` (by id): the merge's result; without them (a photo that isn't on the list, or not yet) all is shown as it was found.
 */
export function shownPieces(found: Array<{ flags: PieceFlags }>, spots: MergePlan['spots'] = [], rows: Map<string, PieceRow> = new Map()): ShownPiece[] {
  const spotOf = new Map(spots.map((s) => [s.found, s]));
  const unsure = new Set(spots.flatMap((s) => s.unsure));
  const one = (outline: number | PieceRow, f: PieceFlags): ShownPiece => ({ outline, flag: f.weak ? 'weak' : 'ok', part: Boolean(f.part), holds: 1 });
  return found.flatMap(({ flags }, i): ShownPiece[] => {
    if (unsure.has(i)) return [];
    if (flags.cut) return flags.clump || flags.weak ? [] : [{ ...one(i, flags), holds: 0 }];
    if (!flags.clump) return [one(i, flags)];
    const s = spotOf.get(i);
    if (s?.clear) return s.known.flatMap((id) => (rows.has(id) ? [one(rows.get(id)!, rows.get(id)!.flags)] : []));
    return [{ outline: i, flag: 'clump', part: false, holds: s ? Math.max(1, s.known.length + s.rest) : piecesIn(flags) }];
  });
}

/** The counts of the result card (scanResult.ts PiecesCounts). */
export function shownCounts(shown: ShownPiece[]): {
  count: number;
  about: boolean;
  ready: number;
  faint: number;
  part: number;
  clumps: number;
  inClumps: number;
} {
  const c = { count: 0, about: false, ready: 0, faint: 0, part: 0, clumps: 0, inClumps: 0 };
  for (const p of shown) {
    if (!p.holds) continue;
    c.count += p.holds;
    if (p.flag === 'clump') {
      c.clumps++;
      c.inClumps += p.holds;
      c.about ||= p.holds > 1;
    } else if (p.part) c.part++;
    else if (p.flag === 'weak') c.faint++;
    else c.ready++;
  }
  return c;
}

/**
 * The outlines to draw on the photo's preview. `preview`: the found ones in its px; `imgToTable` (photo px → table mm) and `scale` (preview
 * px per photo px) bring a known piece's there.
 */
export function shownOutlines(
  shown: ShownPiece[],
  preview: number[][],
  photo: { imgToTable: Mat3; scale: number } | null,
): Array<{ points: number[]; flag: ShownPiece['flag'] }> {
  const toImg = photo && invertH(photo.imgToTable);
  return shown.flatMap(({ outline, flag }) => {
    if (typeof outline === 'number') return [{ points: preview[outline]!, flag }];
    if (!photo || !toImg) return [];
    const points: number[] = [];
    for (let i = 0; i < outline.outlineMm.length; i += 2) {
      const [x, y] = applyH(toImg, [outline.table.x + outline.outlineMm[i]!, outline.table.y + outline.outlineMm[i + 1]!]);
      points.push(x * photo.scale, y * photo.scale);
    }
    return [{ points, flag }];
  });
}
