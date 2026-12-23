/** What a piece's flags say about its outline (M10 part 5). */
import type { PieceFlags } from './types';

/** It misses a part of the piece or takes in something else, so its size, sides and kind (corner, edge) are not the piece's. */
export const isWrong = (f: PieceFlags): boolean => Boolean(f.part || (f.weak && f.checked));

/** It has been checked and is the piece's own, not one cut from touching pieces. */
export const isRight = (f: PieceFlags): boolean => Boolean(f.checked && !f.weak && !f.part && !f.cut && !f.clump && !f.split);

/** Pieces an outline stands for: 1, or about `touching` for touching pieces (a known group: those in it without a row of their own). */
export function piecesIn(flags: Pick<PieceFlags, 'clump' | 'touching'> | null | undefined): number {
  return flags?.clump ? Math.max(1, Math.round(flags.touching ?? 1)) : 1;
}
