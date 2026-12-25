/**
 * One marker-free scan photo after decoding, as the reader worker's scanFree runs it (moved out of
 * the worker 2026-11-10 so its retries can be tested in Node): the pieces placed on the catalog
 * (src/cv/scanMarkerless.ts), the finished-puzzle check, and the retries for a photo that comes out
 * unusable. Coin, patches and pictures stay in the worker.
 */
import type { Cv } from './loadCv';
import type { PixelBuffer } from './frameAnalyser';
import { DEFAULT_PITCH_MM, type FoundPiece, type FoundRegion } from './pieceFinder';
import { alignToSeams, puzzleQuad, readAssembledGrid, SEAM_OK, type AssembledGrid } from './assembledGrid';
import { linesBeyond, onPuzzle } from './onPuzzle';
import { puzzleByNet } from './puzzleNet';
import { checkQuad } from './rectify';
import {
  findPiecesAt,
  flagPartOutlines,
  REAL_PIECE_AREA_SHARE,
  RESCALE_LIMIT,
  scanMarkerless,
  startPxPerMm,
  type PieceRowLike,
  type PrePassMemo,
  type ScanMarkerlessResult,
} from './scanMarkerless';
import { readShape, READ_OK } from './shapeRead';
import { localPieceArea } from './splitClumps';
import { applyH, fitHomography } from '../geo/homography';
import type { TableModel, Vec2 } from '../project/types';

export interface FreePixelsOptions {
  catalog: PieceRowLike[];
  pitchMm: number;
  zoom: number;
  kind: 'overview' | 'detail';
  table: TableModel | null;
  /** The box's piece count and the chosen grid: for the finished-puzzle check (none without a count). */
  pieceCount?: number;
  grid?: { cols: number; rows: number } | null;
  /** The scale of an earlier photo (px per mm) and its larger side (px), scaled to this photo's size. */
  scaleHint?: { pxPerMm: number; maxSide: number } | null;
  /** Taken to see how far the puzzle is, not to scan loose pieces. */
  ofPuzzle?: boolean;
}

export interface FreePixelsResult {
  r: ScanMarkerlessResult;
  /** Set when the photo shows a finished (or nearly finished) puzzle. */
  finished: AssembledGrid | null;
  /**
   * Only for a finished puzzle whose pieces the scan found at a scale far from the puzzle's own
   * (more than RESCALE_LIMIT apart): the pieces found again at the puzzle's scale (photo px), to
   * count the loose ones beside it from (see looseFromGridScale).
   */
  looseFound?: FoundPiece[];
}

/** Finished-puzzle check: the assembled area covers at least this share of the photo… */
export const FINISHED_MIN_SHARE = 0.2;
/** …its seams count within this share of the box's pieces… */
export const FINISHED_COUNT_TOL = 0.06;
/**
 * …and at most this share of its cells look empty in a photo taken of the puzzle ("Photograph the puzzle so far"). (The owner's IMG_9244
 * has 197 pieces missing, 0.2; their half-built puzzle, IMG_9224, reads 0.36, at a wrong count of rows.)
 */
export const FINISHED_MAX_GAPS = 0.25;
/**
 * In a photo taken to scan pieces, at most this share, counting only the gaps in the light of the table beside the puzzle: until M10 part
 * 10 only those were seen. With more missing, the loose pieces beside the puzzle are what the photo is about: from a finished puzzle's
 * photo they are not added.
 */
export const FINISHED_MAX_GAPS_SCAN = 0.1;
/**
 * A puzzle found by its net of seams: rows and columns as the seams repeat are at most this far off their count (26 pictures and 4 photos of
 * a real one: 0.22 at most; the box lid on IMG_9246, 38 × 53, was taken for 28 × 36).
 */
export const NET_COUNT_TOL = 0.5;
/** …and when the puzzle's grid isn't known, they count up to at least this share of the box's pieces (18 × 27 = 486 in a box of 500). */
export const NET_LEAST_COUNT = 0.97;
/**
 * With many of a side's pieces missing the net ends at the next row, and it would be a whole puzzle with a row less. But where so many of the
 * lines between its pieces go on beyond a side, there is one more row (onPuzzle.ts linesBeyond). 2 at most do by chance (54 photos and
 * pictures, loose pieces beside some); 7 to 20 did with a half to a quarter of the row in place.
 */
export const NET_ROW_BEYOND = 4;
/**
 * In a photo taken to scan pieces, a finished puzzle is looked for by its seams only with so many odd things (regions of kind 'object') in it,
 * or a big joined area: a pale sky's pieces run together into 29 and more of them (25 pictures); the other photos have 20 at most.
 */
export const SKY_OBJECTS = 25;
/** Fewer clean single pieces (not cut, not touching others) than this: the photo can't be used. */
export const MIN_CLEAN_PIECES = 5;
/** Pieces found by their rims alone are proof of a photo's scale when so many, and this share of all, are as big as half of them are, within this. */
export const RIMS_ALIKE = { pieces: 8, share: 0.75, within: 0.25 };
/**
 * A scale hint this close to the nominal starting scale is not retried without it: the scan would
 * start from almost the same place (the same 10 % the scale checks use to decide whether detecting
 * again is worth it).
 */
const HINT_SAME = 0.1;

// Not the pieces found by their edges alone (M10 part 4): at a wrong scale the second look finds "pieces" too (shot-9273 with a
// stale hint: the 5th), and the photo would then not be scanned again. Unless there are so many of one size that the scale was
// measured from them: a photo of pale pieces only.
const clean = (r: ScanMarkerlessResult, pieces = r.pieces) => pieces.filter((p) => !p.flags.cut && !p.flags.clump && (!p.byEdge || r.paleScale)).length;
// Nor those found by their rims alone (M10 part 9): with a hint of 10.5 px/mm IMG_9226 had 5 of them beside its one clean piece.
const tooFew = (r: ScanMarkerlessResult, pieces = r.pieces) =>
  clean(
    r,
    pieces.filter((p) => !p.rimOnly),
  ) < MIN_CLEAN_PIECES;
// Unless they are many, and nearly all of one size: at a wrong scale they are bits of all sizes (M10 part 12: 15 white pieces in a box lid, IMG_9440).
const byRims = (pieces: FoundPiece[]): boolean => {
  const areas = pieces
    .filter((p) => !p.flags.cut && !p.flags.clump && !p.byEdge)
    .map((p) => p.areaMm2)
    .sort((a, b) => a - b);
  const usual = areas[areas.length >> 1] ?? 0;
  const alike = areas.filter((a) => Math.abs(a / usual - 1) <= RIMS_ALIKE.within).length;
  return alike >= RIMS_ALIKE.pieces && alike >= RIMS_ALIKE.share * areas.length;
};
/** How many of the single pieces read as one, by their corners and sides. */
const reads = (r: ScanMarkerlessResult) => r.pieces.filter((p) => !p.flags.cut && !p.flags.clump && (readShape(p.outlineMm)?.quality ?? 0) >= READ_OK).length;
/** Many single pieces, but hardly any that reads as one (on the owner's photos of loose pieces half of them do at least, mostly nine in ten). */
const unread = (r: ScanMarkerlessResult) => clean(r) >= MIN_CLEAN_PIECES && reads(r) < 0.2 * clean(r);
const unusable = (r: ScanMarkerlessResult) => tooFew(r) && !byRims(r.pieces);
/** Too few clean single pieces at the scale the scan settled on, whether it was placed or not. */
const spoiled = (r: ScanMarkerlessResult) => {
  const pieces = r.registered ? r.pieces : (r.unplaced ?? []);
  return tooFew(r, pieces) && !byRims(pieces);
};

export function scanFreePixels(cv: Cv, rgba: PixelBuffer, opts: FreePixelsOptions): FreePixelsResult {
  const base = { catalog: opts.catalog, pitchMm: opts.pitchMm, zoom: opts.zoom, kind: opts.kind, table: opts.table };
  const hint = opts.scaleHint ? (opts.scaleHint.pxPerMm * Math.max(rgba.width, rgba.height)) / opts.scaleHint.maxSide : null;
  const net: NetMemo = {};
  if (opts.ofPuzzle) {
    // A photo of the puzzle (M10 part 11): it is looked for by its seams first, in half a second. Then no piece has to be placed, and no scale
    // to be found: what is left to do is to count the loose pieces beside it and on it.
    const t0 = performance.now();
    const finished = puzzleBySeams(cv, rgba, opts, net);
    if (finished && isGrid(finished, opts.grid)) {
      const looseFound = piecesRound(cv, rgba, finished, opts);
      return { r: { ...NOTHING_PLACED, timings: { total: performance.now() - t0 } }, finished, looseFound };
    }
  }
  // The scale pre-pass depends only on the photo, pitch, zoom and table: the scan with the hint and
  // the one without (below) share it.
  const prePass: PrePassMemo = {};
  let r = scanMarkerless(cv, rgba, { ...base, ppmHint: hint, prePass });
  // The finished check comes first: on a photo of the finished puzzle the pieces are not used, so
  // the retries below can't help it (review 2026-11-10: the other-zoom retry cost 1.4 s on IMG_9272).
  let finished = finishedPuzzle(cv, rgba, r.regions, opts, net);
  // A stale scale hint (an earlier photo taken from another height) can spoil the photo: too few
  // single pieces come out to measure the scale, so it is not placed either. Then scan once more
  // from the normal starting guess and keep the better result (review 2026-11-10: IMG_9226 with a
  // hint of 10.5 px/mm found 6 pieces instead of 59, 1 of them clean). A photo that can't be placed
  // saves nothing, so a bad hint used to stay for the rest of the batch.
  // Not for every photo that isn't placed: with 5 or more clean pieces its scale was measured, and
  // such a photo usually just doesn't match (a good hint). Scanning those again gave the same answer
  // at 1.4–2× the time (check 2026-11-10: IMG_9127, 9226, 9227 with their own scale as the hint).
  // The cost: IMG_9245 with a stale 3.34 (23 clean pieces at a wrong 3.0 px/mm) stays not placed,
  // as before.
  if (!finished && hint !== null && spoiled(r)) {
    const W = rgba.width;
    const H = rgba.height;
    if (Math.abs(startPxPerMm(W, H, opts.zoom, hint) / startPxPerMm(W, H, opts.zoom, null) - 1) > HINT_SAME) {
      const plain = scanMarkerless(cv, rgba, { ...base, prePass });
      const plainFinished = finishedPuzzle(cv, rgba, plain.regions, opts, net);
      if (better(plain, plainFinished, r, finished)) {
        r = { ...plain, timings: { ...plain.timings, retriedNoHint: 1 } };
        finished = plainFinished;
      }
    }
  }
  // The camera's zoom reading isn't always right (and a close-up may be taken at 1×): if the
  // photo couldn't be used, try once more assuming the other zoom.
  // Only when it found too few single pieces to measure a scale (a wrong zoom guess); a photo
  // that was measured but didn't match is not retried (that would only double the time).
  // (Nor when its scale was only a guess on a rough table, M10 part 9: at a wrong one there are outlines by their rims, too.)
  // (Nor when hardly any of its pieces reads as one: its scale was measured from bits, M10 part 12.)
  if (!finished && (unusable(r) || r.guessed || unread(r))) {
    const other = scanMarkerless(cv, rgba, { ...base, zoom: opts.zoom >= 1.5 ? 1 : 2 });
    // A measured scale is better than a guess. Else the one with more pieces: in a heap or a lid they are found by their rims only.
    // (Of two guesses the one with more that reads as pieces: at a wrong scale there are only bits, M10 part 12.)
    const better = r.guessed
      ? !other.guessed || unusable(r) || reads(other) > reads(r)
      : unread(r)
        ? reads(other) >= MIN_CLEAN_PIECES
        : clean(other) > clean(r);
    if (!unusable(other) && better) {
      r = { ...other, timings: { ...other.timings, retriedOtherZoom: 1 } };
      finished = finishedPuzzle(cv, rgba, r.regions, opts, net);
    }
  }
  return { r, finished, looseFound: finished ? looseFromGridScale(cv, rgba, r, finished, opts) : undefined };
}

/**
 * The loose pieces beside a finished puzzle are counted from the pieces the scan found, at the
 * scale it settled on. When that is far from the puzzle's own scale (a scale hint from another
 * photo, or a scale measured from the puzzle's picture), the pieces come out as specks or blobs
 * and are not counted, so they are found once more at the puzzle's scale: one more detection, on
 * such photos only (review 2026-11-10: IMG_9244 with the batch's catalog and its overview's
 * 2.86 px/mm as the hint settled at 1.15 px/mm and counted 0 loose pieces; now 16, by eye 14).
 * Undefined when the scan's own pieces will do (within RESCALE_LIMIT, as for all of the owner's
 * finished photos without a hint).
 */
function looseFromGridScale(cv: Cv, rgba: PixelBuffer, r: ScanMarkerlessResult, finished: AssembledGrid, opts: FreePixelsOptions): FoundPiece[] | undefined {
  const at = r.registered ? r.pxPerMm : r.unplacedPxPerMm;
  const own = gridPxPerMm(finished, opts.pitchMm);
  return !at || Math.abs(at / own - 1) <= RESCALE_LIMIT ? undefined : piecesRound(cv, rgba, finished, opts);
}

/** The pieces beside a finished puzzle and on it, found at its own scale. */
function piecesRound(cv: Cv, rgba: PixelBuffer, finished: AssembledGrid, opts: FreePixelsOptions): FoundPiece[] {
  const pxPerMm = gridPxPerMm(finished, opts.pitchMm);
  const pieceAreaMm2 = REAL_PIECE_AREA_SHARE * opts.pitchMm * opts.pitchMm;
  const puzzle = { corners: finished.cornersPx, places: onPuzzle(rgba, finished).places() };
  const { pieces } = findPiecesAt(cv, rgba, { pxPerMm, zoom: opts.zoom, table: opts.table, pieceAreaMm2, puzzle }).res;
  return flagPartOutlines(pieces, localPieceArea(pieces));
}

/** The scan of a photo in which no pieces are to be listed. */
const NOTHING_PLACED: Omit<ScanMarkerlessResult, 'timings'> = {
  pieces: [],
  regions: [],
  photoToCatalog: null,
  imgToCatalog: null,
  registered: false,
  isNewFrame: false,
  pxPerMm: null,
  inliers: 0,
  rmsMm: 0,
  confidence: 0,
};

/** a is better than b: a finished puzzle, else placed, else more clean single pieces. */
function better(a: ScanMarkerlessResult, aFinished: AssembledGrid | null, b: ScanMarkerlessResult, bFinished: AssembledGrid | null): boolean {
  if (Boolean(aFinished) !== Boolean(bFinished)) return Boolean(aFinished);
  if (a.registered !== b.registered) return a.registered;
  return clean(a) > clean(b);
}

/** What the net of seams gave (puzzleNet.ts): it depends only on the photo, so it is looked for once, however often the photo is scanned. */
export interface NetMemo {
  found?: AssembledGrid | null;
}

/**
 * A finished puzzle: most of the photo is one assembled area whose seams count up to the box's
 * pieces with few gaps (owner's request 2026-11-08). Checked on close-ups too: after the first
 * overview the scan screen switches to close-ups, and the owner's photo of the puzzle with its
 * holes was then read as a close-up, its holes never looked for and 11 of its spots taken for
 * loose pieces (2026-11-09). A close-up of part of the puzzle can't count up to the box's pieces.
 */
export function finishedPuzzle(cv: Cv, rgba: PixelBuffer, regions: FoundRegion[] | undefined, opts: PuzzleOptions, net: NetMemo = {}): AssembledGrid | null {
  const big = (regions ?? []).filter((g) => g.kind === 'assembled').sort((a, b) => outlineArea(b.outlineImg) - outlineArea(a.outlineImg))[0];
  const share = big ? outlineArea(big.outlineImg) / (rgba.width * rgba.height) : 0;
  const byColour = big && opts.pieceCount && share >= FINISHED_MIN_SHARE ? readFinished(cv, rgba, puzzleQuad(cv, rgba, big.outlineImg), opts) : null;
  if (byColour && isGrid(byColour, opts.grid)) return byColour;
  // Not found by its colours, or not as the puzzle's grid: a pale sky can pass for table (M10 part 11). Then by its seams, where the scan saw
  // a big joined area, or many odd things as a sky's pieces are when they run together.
  const odd = (regions ?? []).filter((g) => g.kind === 'object').length;
  if (!opts.ofPuzzle && share < FINISHED_MIN_SHARE && odd < SKY_OBJECTS) return byColour;
  const bySeams = puzzleBySeams(cv, rgba, opts, net);
  return bySeams && (!byColour || isGrid(bySeams, opts.grid)) ? bySeams : byColour;
}

type PuzzleOptions = Pick<FreePixelsOptions, 'pieceCount' | 'grid' | 'ofPuzzle'>;

/** Whether a count is the puzzle's known grid, either way round (true when none is known). */
const isGrid = (g: Pick<AssembledGrid, 'cols' | 'rows'>, grid: PuzzleOptions['grid']): boolean =>
  !grid || (g.cols === grid.cols && g.rows === grid.rows) || (g.cols === grid.rows && g.rows === grid.cols);

/** The puzzle read at these four corners, when its seams count up to the box's pieces and not too many are missing. */
function readFinished(
  cv: Cv,
  rgba: PixelBuffer,
  corners: Array<[number, number]> | null,
  { pieceCount, grid = null, ofPuzzle }: PuzzleOptions,
  count?: { nX: number; nY: number },
): AssembledGrid | null {
  if (!corners || !pieceCount || checkQuad(corners, 16)) return null;
  const g = readAssembledGrid(cv, rgba, corners, { pieceCount, grid, count });
  if (!g || g.seamStrength < SEAM_OK) return null;
  const cells = g.cols * g.rows;
  if (Math.abs(cells / pieceCount - 1) > FINISHED_COUNT_TOL || g.gaps.length > FINISHED_MAX_GAPS * cells) return null;
  return ofPuzzle || g.sameLight <= FINISHED_MAX_GAPS_SCAN * cells ? g : null;
}

/** The finished puzzle found by its net of seams (puzzleNet.ts), whatever its colours. */
function puzzleBySeams(cv: Cv, rgba: PixelBuffer, opts: PuzzleOptions, net: NetMemo): AssembledGrid | null {
  const { pieceCount, grid = null } = opts;
  if (!pieceCount) return null;
  if (net.found === undefined) {
    const corners = puzzleByNet(cv, rgba, pieceCount);
    const found = corners && !checkQuad(corners, 16) ? alignToSeams(cv, rgba, corners, { pieceCount, grid }) : null;
    const at = found && withRowsBeyond(rgba, found);
    const g = at && readFinished(cv, rgba, at.corners, opts, at);
    // The count was found with the puzzle's grid in mind: the seams' own repeat must say the same.
    const agrees = g && Math.abs(g.colsExact - g.cols) <= NET_COUNT_TOL && Math.abs(g.rowsExact - g.rows) <= NET_COUNT_TOL;
    net.found = agrees && (grid || g.cols * g.rows >= NET_LEAST_COUNT * pieceCount) ? g : null;
  }
  return net.found;
}

type Aligned = NonNullable<ReturnType<typeof alignToSeams>>;

/** The puzzle with the rows and columns that go on beyond the sides found: with some of their pieces missing (NET_ROW_BEYOND). */
function withRowsBeyond(rgba: PixelBuffer, found: Aligned): Aligned {
  let at = found;
  for (let round = 0; round < 3; round++) {
    const { corners, nX, nY } = at;
    if (checkQuad(corners, 16)) return at;
    const [top, right, bottom, left] = linesBeyond(rgba, { cornersPx: corners, cols: nX, rows: nY }).map((n) => (n >= NET_ROW_BEYOND ? 1 : 0)) as [
      number,
      number,
      number,
      number,
    ];
    if (!(top + right + bottom + left)) return at;
    const frame = (l: number, t: number, r: number, b: number): Vec2[] => [
      [l, t],
      [r, t],
      [r, b],
      [l, b],
    ];
    const toPhoto = fitHomography(frame(0, 0, nX, nY), corners as Vec2[]);
    if (!toPhoto) return at;
    at = { corners: frame(-left, -top, nX + right, nY + bottom).map((q) => applyH(toPhoto, q)), nX: nX + left + right, nY: nY + top + bottom };
  }
  return at;
}

/**
 * Loose pieces beside a finished puzzle: outlines a scan would keep (not cut by the photo's edge,
 * not found only in part) whose centre lies at least LOOSE_MIN_OUTSIDE of a cell outside the
 * puzzle, at least LOOSE_MIN_AREA of a piece's top face (the cell size comes from the seams count), and that look like a piece at all.
 * Pieces touching each other count once (three or more in one outline may read as no piece, and don't count then). Owner's photos (2026-11-10): IMG_9280 8, IMG_9281 18,
 * IMG_9244 14, as counted by eye; the bits of floor and shoes beside IMG_9280 (0.3–0.45 of a
 * piece) and the false "pieces" on the puzzle's own picture are left out.
 */
export function loosePiecesBeside(pieces: Array<Pick<FoundPiece, 'outlineImg' | 'flags'>>, grid: Pick<AssembledGrid, 'cornersPx' | 'cols' | 'rows'>): number {
  const quad = grid.cornersPx;
  const cell = outlineArea(quad.flat()) / Math.max(1, grid.cols * grid.rows);
  const side = Math.sqrt(cell);
  let n = 0;
  for (const p of pieces) {
    if (p.flags.cut || p.flags.part || p.outlineImg.length < 6) continue;
    if (outlineArea(p.outlineImg) < LOOSE_MIN_AREA * REAL_PIECE_AREA_SHARE * cell) continue;
    if (outsideBy(quad, centroid(p.outlineImg)) >= LOOSE_MIN_OUTSIDE * side && !isNoPiece(p.outlineImg, side)) n++;
  }
  return n;
}

// M10 fix: pieces lying on a nearly finished puzzle (review 2026-11-11, IMG_9244).
/** What lies on a finished puzzle. */
export interface OnPuzzleCount {
  /** Loose pieces found on its print and in its holes. Up to 2 can be false: shapes in its print. */
  pieces: number;
  /** One or more lie in its holes for sure. */
  inHoles: boolean;
}

/**
 * Pieces lying on the puzzle (on its picture, or in its holes): outlines a scan would keep (not cut,
 * not found only in part) at least LOOSE_MIN_AREA of a piece's top face whose centre lies at least
 * ON_PUZZLE_MIN_INSIDE of a cell inside the puzzle, and that are loose pieces, not the puzzle's own or
 * shapes in its print (onPuzzle.ts). The empty spots under and around them can't be
 * seen, so the gaps read from such a photo are not all of them (Scan's saveOpenSpots). Owner's photos
 * (2026-12-24): IMG_9244 18, 16 of them in its holes (14 by eye; 36 of its 197 holes lie under loose pieces), none on IMG_9280, 9281 and 9272.
 */
export function piecesOnPuzzle(
  rgba: PixelBuffer,
  pieces: Array<Pick<FoundPiece, 'outlineImg' | 'flags'>>,
  grid: Pick<AssembledGrid, 'cornersPx' | 'cols' | 'rows' | 'gaps'>,
): OnPuzzleCount {
  const quad = grid.cornersPx;
  const on = onPuzzle(rgba, grid);
  const cell = outlineArea(quad.flat()) / Math.max(1, grid.cols * grid.rows);
  const side = Math.sqrt(cell);
  const kinds = pieces.map((p) => {
    if (p.flags.cut || p.flags.part || p.outlineImg.length < 6) return null;
    if (outlineArea(p.outlineImg) < LOOSE_MIN_AREA * REAL_PIECE_AREA_SHARE * cell) return null;
    const c = centroid(p.outlineImg);
    return outsideBy(quad, c) === 0 && insideBy(quad, c) >= ON_PUZZLE_MIN_INSIDE * side ? on.loose(p.outlineImg) : null;
  });
  return { pieces: kinds.filter(Boolean).length, inHoles: kinds.includes('in a hole') || on.filled() };
}

/** A piece on the puzzle lies at least this many cells inside its outline (false blobs on the print hug its edge). */
export const ON_PUZZLE_MIN_INSIDE = 1;

/** Distance from p to the nearest side of the polygon. */
function insideBy(poly: ReadonlyArray<readonly [number, number]>, p: [number, number]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i]!;
    const [bx, by] = poly[(i + 1) % poly.length]!;
    const ex = bx - ax;
    const ey = by - ay;
    const l2 = ex * ex + ey * ey || 1e-12;
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * ex + (p[1] - ay) * ey) / l2));
    d = Math.min(d, Math.hypot(p[0] - ax - t * ex, p[1] - ay - t * ey));
  }
  return d;
}

/** The finished puzzle's scale (photo px per mm): a cell is one piece pitch across. */
export function gridPxPerMm(grid: Pick<AssembledGrid, 'cornersPx' | 'cols' | 'rows'>, pitchMm: number): number {
  return Math.sqrt(outlineArea(grid.cornersPx.flat()) / Math.max(1, grid.cols * grid.rows)) / pitchMm;
}

/** Doesn't look like a piece in the least: a coin, a box of matches, a box's corner (IMG_9441, 9444). 63 loose ones on three photos do. */
function isNoPiece(outline: number[], side: number): boolean {
  const s = readShape(outline.map((v) => (v * DEFAULT_PITCH_MM) / side));
  return (s?.quality ?? 0) < 0.25 && (s?.fit ?? 0) < 0.1;
}

/** A loose piece's centre lies at least this many cells outside the puzzle (an edge piece of the puzzle sits on its border). */
export const LOOSE_MIN_OUTSIDE = 0.5;
/** …and its outline is at least this share of a piece's top face (whole loose pieces measured 0.86–1.7 on the owner's photos). */
export const LOOSE_MIN_AREA = 0.6;

function outlineArea(o: number[]): number {
  let a = 0;
  for (let i = 0, n = o.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += o[i]! * o[j + 1]! - o[j]! * o[i + 1]!;
  }
  return Math.abs(a) / 2;
}

function centroid(o: number[]): [number, number] {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, n = o.length; i < n; i += 2) {
    const j = (i + 2) % n;
    const cr = o[i]! * o[j + 1]! - o[j]! * o[i + 1]!;
    a += cr;
    cx += (o[i]! + o[j]!) * cr;
    cy += (o[i + 1]! + o[j + 1]!) * cr;
  }
  if (Math.abs(a) < 1e-9) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < o.length; i += 2) {
      sx += o[i]!;
      sy += o[i + 1]!;
    }
    return [(2 * sx) / o.length, (2 * sy) / o.length];
  }
  return [cx / (3 * a), cy / (3 * a)];
}

/** How far p lies outside the convex polygon (0 inside). */
function outsideBy(poly: ReadonlyArray<readonly [number, number]>, p: [number, number]): number {
  const n = poly.length;
  let area = 0;
  for (let i = 0; i < n; i++) area += poly[i]![0] * poly[(i + 1) % n]![1] - poly[(i + 1) % n]![0] * poly[i]![1];
  const s = area >= 0 ? 1 : -1;
  let out = false;
  let d = Infinity;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]!;
    const [bx, by] = poly[(i + 1) % n]!;
    const ex = bx - ax;
    const ey = by - ay;
    if ((ex * (p[1] - ay) - ey * (p[0] - ax)) * s < 0) out = true;
    const l2 = ex * ex + ey * ey || 1e-12;
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * ex + (p[1] - ay) * ey) / l2));
    d = Math.min(d, Math.hypot(p[0] - ax - t * ex, p[1] - ay - t * ey));
  }
  return out ? d : 0;
}
