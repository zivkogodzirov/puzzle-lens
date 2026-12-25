/**
 * The marker-free photo path (owner's decision: no printed markers). Pure function of the decoded
 * photo and the catalog, so it runs in the reader worker and in Node tests alike.
 *
 *  1. Scale: findPieces runs at the nominal scale for the zoom (1×: ~4 px/mm, 2×: ~9 px/mm at
 *     12 MP); the MODE of the single pieces' top-face areas (full resolution; not cut, not clumps,
 *     not weak, near-square) ↔ the cell pitch gives the real scale (measureScale). Within 15 %
 *     the result is just rescaled; further off, findPieces runs again at the measured scale.
 *  2. Provisional frame: photo px → mm by that scale, origin at the image centre, axes as the
 *     image (the phone is held flat; no tilt correction).
 *  3. findPieces with no marker map.
 *  4. Empty catalog → this photo defines the frame (isNewFrame). Otherwise registerPieces
 *     (src/geo/registerPieces.ts) maps the photo onto the catalog; if it can't, nothing is
 *     returned (no guessing). When the registered scale says the estimate was off by > 15 %,
 *     findPieces runs again at the corrected scale (its size gates and wall model depend on it)
 *     and registration is repeated.
 *  5. Outlines and centres are mapped into the catalog frame; area, size and angle recomputed there.
 */
import { readShape, READ_OK } from './shapeRead';
import { NOT_PIECE, shareOn } from './notPieces';
import { insideShare, localPieceArea, refineClumps, withDoubt, type Refined } from './splitClumps';
import type { Cv } from './loadCv';
import type { PixelBuffer } from './frameAnalyser';
import {
  DEFAULT_PITCH_MM,
  estimatePxPerMm,
  findPieces,
  minAreaRect,
  polyAreaCentroid,
  SEG,
  type FindResult,
  type FoundPiece,
  type FoundRegion,
  type KnownPuzzle,
} from './pieceFinder';
import { applyH, IDENTITY, invertH, mulH } from '../geo/homography';
import { restIn } from '../geo/outlines';
import { nominalIntrinsics } from '../geo/pose';
import { registerPieces, type RegCatalogPiece, type Registration } from '../geo/registerPieces';
import { piecesIn } from '../project/pieceFlags';
import type { Mat3, PieceFlags, TableModel, Vec2 } from '../project/types';
import { inPoly } from './tableModel';

export interface PieceRowLike extends RegCatalogPiece {
  /** Its outline around its spot (mm): the scan then tells whether that is empty (ScanMarkerlessResult.gone), and which touching pieces are known. */
  outlineMm?: number[];
  /** `clump`: a group of touching pieces, not known one by one. */
  flags?: Pick<PieceFlags, 'clump'>;
}

export interface ScanMarkerlessOptions {
  catalog: PieceRowLike[];
  /** Cell pitch (mm), default 18.6 (Ravensburger 1000: √(17.8 × 19.4)). */
  pitchMm?: number;
  /**
   * Area of a piece's found top face ÷ its cell's area (default 0.79, measured on the owner's real
   * photos: die-cut pieces have rounded top edges, so the printed face seen from above is smaller
   * than the cell). The synthetic generator draws exact cells: pass 1 for synthetic photos.
   */
  pieceAreaShare?: number;
  zoom: number;
  kind: 'overview' | 'detail';
  table: TableModel | null;
  /**
   * The expected scale (photo px per mm), e.g. from the previous photo of this scan at the same
   * zoom (M8 part 3): detection starts there instead of at the nominal guess, which saves the second
   * detection when the guess is far off. Checked against the pieces like the guess, but a wrong hint
   * can still spoil the photo: when too few single pieces come out to measure the scale and the
   * pre-pass finds none either, nothing goes back to the nominal guess (review 2026-11-10: IMG_9226
   * with a hint of 10.5 px/mm found 6 pieces instead of 59 and could not be placed). The reader
   * worker therefore scans such a photo once more without the hint (src/cv/scanFreePixels.ts).
   */
  ppmHint?: number | null;
  /**
   * Keeps the scale pre-pass for another scan of the same photo at the same pitch, zoom and table
   * (it depends only on those): scanFreePixels passes one to the scan with a hint and to the one
   * without it.
   */
  prePass?: PrePassMemo;
}

/** The scale pre-pass's answer, once run (it is often null: nothing found); undefined = not run yet. */
export interface PrePassMemo {
  value?: ReturnType<typeof estimatePxPerMm>;
}

/**
 * The scale detection starts from (photo px per mm): the hint when it is sane, else the nominal
 * scale for the zoom (hand-held at ~65–75 cm: 1× ≈ 4 px/mm, 2× ≈ 9 px/mm at 12 MP).
 */
export function startPxPerMm(W: number, H: number, zoom: number, ppmHint?: number | null): number {
  return ppmHint && ppmHint > 0.5 && ppmHint < 60 ? ppmHint : (zoom >= 2 ? 9 : 4) * (Math.max(W, H) / 4032);
}

export interface ScanMarkerlessResult {
  /** Pieces with outlineMm / centreMm / areaMm2 / sizeMm / angleDeg in the CATALOG frame. */
  pieces: FoundPiece[];
  /** Assembled areas and objects (outlineMm in the catalog frame; in this photo's own provisional frame when not registered). */
  regions: FoundRegion[];
  /** Photo provisional mm → catalog mm (identity for a new frame), null when not registered. */
  photoToCatalog: Mat3 | null;
  /** Photo px → catalog mm, null when not registered. */
  imgToCatalog: Mat3 | null;
  registered: boolean;
  isNewFrame: boolean;
  /** The scale was measured from pale outlines only (WEAK_SCALE). */
  paleScale?: boolean;
  /** The first look could not measure the scale: it comes from outlines by their rims, on a rough table, found at a scale that was a guess. */
  guessed?: boolean;
  /** Of the catalog's pieces given with an outline: those whose spot is seen empty in this photo. */
  gone?: string[];
  /** Photo px per catalog mm (null when not registered). */
  pxPerMm: number | null;
  inliers: number;
  rmsMm: number;
  confidence: number;
  timings: Record<string, number>;
  /**
   * Only when not registered: the pieces found all the same (photo px; mm in this photo's own
   * frame). Used only to count the loose pieces lying beside a finished puzzle, which are not
   * catalogued (2026-11-10); `pieces` stays empty.
   */
  unplaced?: FoundPiece[];
  /** Only when not registered: the scale `unplaced` was found at (photo px per mm of this scan's pitch). */
  unplacedPxPerMm?: number;
}

/** Re-run detection when the registered scale differs from the estimate by more than this. */
export const RESCALE_LIMIT = 0.3;
/** On a rough table whose scale was only a guess, the pieces are looked for again when the scale measured from their rims is off by more than this. */
export const ROUGH_AGAIN = 0.025;
/** Closer-than-usual check: at least this many piece-shaped clumps (each below CLOSE_MAX_AREA × a piece); the new scale is kept when it gives CLOSE_CLUMP_RATIO × the single pieces. */
export const CLOSE_MIN_CLUMPS = 6;
export const CLOSE_CLUMP_RATIO = 1.5;
export const CLOSE_MAX_AREA = 6;
/** Found top-face area ÷ cell area on real photos (IMG_9224: 12 single pieces, 0.79 ± 0.05 against the assembled frame's scale). */
export const REAL_PIECE_AREA_SHARE = 0.79;
/**
 * Outlines found only in part (owner's IMG_9127, 2026-11-10: a pale white-dress piece on the cream
 * table came out at 0.15 of a piece; IMG_9245, piece backs on brown cardboard: 0.48, 0.52). A
 * single piece under `minShare` × the median of the photo's single pieces is marked `weak` and
 * `part`. Whole pieces on the owner's photos read 0.73 and up at the app's 4032 px (IMG_9224, a
 * tilted photo; 0.77+ on the others); 12 synthetic overview photos: 12 marked, none a whole piece.
 * Partial outlines at 0.7–0.8 can't be told from whole pieces by size. Needs `minSingles` single
 * pieces for the median. On a slanted photo the far pieces are that much smaller, too (M10 part 9: five
 * whole ones on IMG_9224): one as big as the pieces near it is whole.
 */
export const PART_OUTLINE = { minShare: 0.6, minSingles: 8 };

/**
 * A photo of pale pieces only: nearly every outline is `weak`, and too few others are left to measure the scale from (made from
 * the owner's 11 skyline photos: up to 25 % off). With `minPieces` single outlines of one size, and `minShare` of all of that size
 * (0.65–1 there; at most 0.58 on photos of other things), the weak ones measure it, to about 4 %. They are often bitten and hardly
 * ever too big, so the `upper` quantile of their sizes stands for the piece. The owner's 30 photos are read the same with it from
 * starting scales 0.4–2.6 × their own: it does not take over where it shouldn't.
 */
export const WEAK_SCALE = { minPieces: 6, minShare: 0.7, upper: 0.75 };

/** Marks single pieces much smaller than the photo's others as found only in part (see PART_OUTLINE). `near`: a single piece's size (px²) at a point. */
export function flagPartOutlines<T extends Pick<FoundPiece, 'areaMm2' | 'flags' | 'byEdge'> & { outlineImg?: number[] }>(
  pieces: T[],
  near: ReturnType<typeof localPieceArea> = null,
): T[] {
  const single = (p: T) => !p.flags.cut && !p.flags.clump && !p.flags.weak && p.areaMm2 > 0;
  // The median from whole outlines only (not pieces cut from touching ones or found by their edges).
  const areas = pieces
    .filter((p) => single(p) && !p.flags.split && !p.byEdge)
    .map((p) => p.areaMm2)
    .sort((a, b) => a - b);
  if (areas.length < PART_OUTLINE.minSingles) return pieces;
  const limit = PART_OUTLINE.minShare * areas[areas.length >> 1]!;
  const small = (p: T) => {
    if (!single(p) || p.areaMm2 >= limit) return false;
    if (!near || !p.outlineImg) return true;
    const { area, cx, cy } = polyAreaCentroid(p.outlineImg);
    return area < PART_OUTLINE.minShare * near(cx, cy);
  };
  return pieces.map((p) => (small(p) ? { ...p, flags: { ...p.flags, weak: true, part: true } } : p));
}

/** A known piece as this photo shows its spot (px). */
interface KnownSpot {
  piece: PieceRowLike;
  outline: number[];
  centre: Vec2;
}

/** The known pieces on the table (of those with an outline) in this photo. */
function knownSpots(catalog: PieceRowLike[], imgToCatalog: Mat3): KnownSpot[] {
  const toImg = invertH(imgToCatalog);
  if (!toImg) return [];
  return catalog
    .filter((p) => p.outlineMm)
    .map((p) => {
      const outline: number[] = [];
      for (let i = 0; i < p.outlineMm!.length; i += 2) outline.push(...applyH(toImg, [p.table.x + p.outlineMm![i]!, p.table.y + p.outlineMm![i + 1]!]));
      return { piece: p, outline, centre: applyH(toImg, [p.table.x, p.table.y]) };
    });
}

/**
 * Touching pieces on a later photo. A known single piece lies in their outline with its middle, or with `in` of its area. When that is all
 * there is, the outline stands for the known ones (src/project/catalog.ts): cut a little differently each time, the parts didn't match
 * their rows (synthetic val300 rescans: 30 → 57 pieces added twice, 106 → 335 to check). When there are others (pushed against them, or
 * put down there), those are cut out: each known one must be a part of its own (`same` of its area), and the others hardly on them (`other`).
 */
export const TOUCHING_KNOWN = { in: 0.2, same: 0.6, other: 0.3 };

/**
 * What stands for touching pieces on a later photo: their outline and with it the parts that are not known yet, or null (as it is). (A part may
 * be a known piece from elsewhere: the merge tells, and keeps it with the others where it can't.)
 */
function besideKnown(p: FoundPiece, split: () => FoundPiece[] | null, known: KnownSpot[], toCatalog: Mat3): FoundPiece[] | null {
  const T = TOUCHING_KNOWN;
  const singles = known.filter((k) => !k.piece.flags?.clump);
  const here = singles.filter((k) => inPoly(p.outlineImg, ...k.centre) || insideShare(k.outline, p.outlineImg) >= T.in);
  if (!here.length) {
    const all = split();
    return all && [p, ...all];
  }
  const spot = mapPiece(p, toCatalog).outlineMm;
  const taken = here.map(({ piece }) => ({ outline: piece.outlineMm!.map((v, i) => v + (i % 2 ? piece.table.y : piece.table.x)), area: piece.areaMm2 }));
  if (!restIn(spot, piecesIn(p.flags), taken, median(singles.map((k) => k.piece.areaMm2)))) return null;
  const parts = split();
  if (!parts || parts.length <= here.length) return null;
  const own = here.map((k) => parts.findIndex((q) => insideShare(k.outline, q.outlineImg) >= T.same));
  if (own.includes(-1) || new Set(own).size < own.length) return null;
  const others = parts.filter((_, i) => !own.includes(i));
  return others.every((q) => here.every((k) => insideShare(q.outlineImg, k.outline) <= T.other)) ? [p, ...others] : null;
}

function scaleFrame(W: number, H: number, ppm: number): { imgToMm: Mat3; mmToImg: Mat3 } {
  const cx = (W - 1) / 2;
  const cy = (H - 1) / 2;
  return {
    imgToMm: [1 / ppm, 0, -cx / ppm, 0, 1 / ppm, -cy / ppm, 0, 0, 1],
    mmToImg: [ppm, 0, cx, 0, ppm, cy, 0, 0, 1],
  };
}

/**
 * One detection at a given scale, as the scan runs it: the photo mapped to mm by that scale alone
 * (origin at the image centre), no markers, no glare mask. Also used to count the loose pieces
 * beside a finished puzzle at the puzzle's own scale (src/cv/scanFreePixels.ts).
 */
export function findPiecesAt(
  cv: Cv,
  rgba: PixelBuffer,
  o: { pxPerMm: number; zoom: number; table: TableModel | null; pieceAreaMm2: number; secondLater?: boolean; puzzle?: KnownPuzzle },
): { frame: { imgToMm: Mat3; mmToImg: Mat3 }; res: FindResult } {
  const frame = scaleFrame(rgba.width, rgba.height, o.pxPerMm);
  const res = findPieces(cv, rgba, {
    imgToTable: frame.imgToMm,
    tableToImg: frame.mmToImg,
    map: null,
    table: o.table,
    pxPerMm: o.pxPerMm,
    zoom: o.zoom,
    pieceAreaMm2: o.pieceAreaMm2,
    withGlareMask: false,
    secondLater: o.secondLater,
    puzzle: o.puzzle,
  });
  return { frame, res };
}

function mapRegion(g: FoundRegion, H: Mat3): FoundRegion {
  const outlineMm: number[] = [];
  for (let i = 0; i < g.outlineMm.length; i += 2) {
    const q = applyH(H, [g.outlineMm[i]!, g.outlineMm[i + 1]!]);
    outlineMm.push(q[0], q[1]);
  }
  let a = 0;
  const n = outlineMm.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += outlineMm[2 * i]! * outlineMm[2 * j + 1]! - outlineMm[2 * j]! * outlineMm[2 * i + 1]!;
  }
  return { ...g, outlineMm, areaMm2: Math.abs(a / 2) };
}

function mapPiece(p: FoundPiece, H: Mat3): FoundPiece {
  const outlineMm: number[] = [];
  for (let i = 0; i < p.outlineMm.length; i += 2) {
    const q = applyH(H, [p.outlineMm[i]!, p.outlineMm[i + 1]!]);
    outlineMm.push(q[0], q[1]);
  }
  let a = 0;
  let cx = 0;
  let cy = 0;
  const n = outlineMm.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const cr = outlineMm[2 * i]! * outlineMm[2 * j + 1]! - outlineMm[2 * j]! * outlineMm[2 * i + 1]!;
    a += cr;
    cx += (outlineMm[2 * i]! + outlineMm[2 * j]!) * cr;
    cy += (outlineMm[2 * i + 1]! + outlineMm[2 * j + 1]!) * cr;
  }
  const centre: Vec2 = Math.abs(a) > 1e-9 ? [cx / (3 * a), cy / (3 * a)] : applyH(H, p.centreMm);
  const rect = minAreaRect(outlineMm);
  return { ...p, outlineMm, centreMm: centre, areaMm2: Math.abs(a / 2), sizeMm: rect.size, angleDeg: rect.angleDeg };
}

export function scanMarkerless(cv: Cv, rgba: PixelBuffer, opts: ScanMarkerlessOptions): ScanMarkerlessResult {
  const T0 = performance.now();
  const timings: Record<string, number> = {};
  const W = rgba.width;
  const H = rgba.height;
  const pitch = opts.pitchMm ?? DEFAULT_PITCH_MM;
  // (As registerPieces: a missing piece is nowhere.)
  const onTable = opts.catalog.filter((p) => !p.status || p.status === 'table' || p.status === 'pending');
  const share = opts.pieceAreaShare ?? REAL_PIECE_AREA_SHARE;
  const pieceAreaMm2 = share * pitch * pitch;

  let t = performance.now();
  // Start from the hint or the nominal scale for the zoom; the pieces found then measure the real
  // one (below).
  let ppm = startPxPerMm(W, H, opts.zoom, opts.ppmHint);
  // The scale pre-pass depends only on the photo, the pitch, the zoom and the table, so it runs at
  // most once per scan: both checks below may ask for it, and on some photos both did, about 1 s
  // each (review 2026-11-10: owner's IMG_9280, IMG_9225, IMG_9128). It often finds nothing (null),
  // so "not run yet" is undefined. The caller may hand in one already run for this photo.
  const prePass: PrePassMemo = opts.prePass ?? {};
  const estimate = () => {
    if (prePass.value === undefined) prePass.value = estimatePxPerMm(cv, rgba, { pitchMm: pitch, zoom: opts.zoom, table: opts.table });
    return prePass.value;
  };

  const find = (pxPerMm: number) => {
    const t1 = performance.now();
    const { frame: f, res: r } = findPiecesAt(cv, rgba, { pxPerMm, zoom: opts.zoom, table: opts.table, pieceAreaMm2, secondLater: true });
    timings.find = (timings.find ?? 0) + performance.now() - t1;
    // The piece finder's own steps (M8 part 3: where the time goes), summed over its runs.
    for (const [k, v] of Object.entries(r.timings)) if (k !== 'total') timings[`find.${k}`] = (timings[`find.${k}`] ?? 0) + v;
    return { frame: f, res: r };
  };
  let { frame, res } = find(ppm);
  // Scale from the pieces themselves (full-resolution top-face outlines of single pieces).
  t = performance.now();
  let measured = measureScale(res.pieces, ppm, pitch, share);
  if (!measured) {
    // Too few single pieces at the nominal scale: the zoom is not what we were told (a 2×
    // close-up reported as 1×, a phone much higher or lower than usual), so pieces came out as
    // "regions" or specks. The scale-robust pre-pass (it iterates from the blobs it sees) gives a
    // starting point; detect again there and measure properly.
    const pre = estimate();
    if (pre && Math.abs(pre.pxPerMm / ppm - 1) > 0.1) {
      ppm = pre.pxPerMm;
      ({ frame, res } = find(ppm));
      measured = measureScale(res.pieces, ppm, pitch, share);
    }
  }
  // Phone much closer than usual (over a tray or box lid): whole pieces come out as "clumps" and
  // only fragments look like single pieces, so the measured scale is too small. When piece-shaped
  // clumps are at least as many as the singles, detect again at the scales those clumps imply (their
  // median and upper-quartile size: on a grainy lid some pieces are only partly found), and keep the
  // one that gives clearly more single pieces.
  const singles = (r: FindResult) => r.pieces.filter((p) => !p.flags.cut && !p.flags.clump && !p.flags.weak).length;
  const big = res.pieces.filter(
    (p) =>
      !p.flags.cut &&
      p.flags.clump &&
      p.areaMm2 < CLOSE_MAX_AREA * pieceAreaMm2 &&
      Math.max(p.sizeMm[0], p.sizeMm[1]) <= 1.6 * Math.min(p.sizeMm[0], p.sizeMm[1]),
  );
  if (big.length >= Math.max(CLOSE_MIN_CLUMPS, singles(res))) {
    const areas = big.map((p) => p.areaMm2).sort((a, b) => a - b);
    const ks: number[] = [];
    for (const q of [0.5, 0.75]) {
      const k = Math.sqrt(areas[Math.min(areas.length - 1, Math.floor(q * areas.length))]! / pieceAreaMm2);
      if (k > 1 + RESCALE_LIMIT && ks.every((x) => Math.abs(k / x - 1) > 0.1)) ks.push(k);
    }
    let best: { k: number; frame: typeof frame; res: FindResult } | null = null;
    for (const k of ks) {
      const alt = find(ppm * k);
      if (singles(alt.res) > CLOSE_CLUMP_RATIO * singles(res) && (!best || singles(alt.res) > singles(best.res))) best = { k, ...alt };
    }
    if (best) {
      ppm *= best.k;
      ({ frame, res } = best);
      measured = measureScale(res.pieces, ppm, pitch, share);
    }
  }
  // Phone much closer still (3–4× the usual scale): whole pieces come out as "objects" and
  // "assembled areas", too big even for the clump check above, and fragments measure a small,
  // wrong scale (owner's IMG_9277, 2026-11-09: 3.7 px/mm instead of ~13; the same pieces as
  // IMG_9276 could not be matched). When such blobs far outnumber the clean single pieces, ask the
  // scale-robust pre-pass, and keep its scale when it gives clearly more single pieces.
  {
    const blobs = res.pieces.filter((p) => p.flags.clump && !p.flags.cut).length + res.regions.length;
    if (blobs >= CLOSE_MIN_CLUMPS && blobs > CLOSE_CLUMP_RATIO * singles(res)) {
      const pre = estimate();
      if (pre && pre.pxPerMm / ppm > 1 + RESCALE_LIMIT) {
        const alt = find(pre.pxPerMm);
        if (singles(alt.res) > CLOSE_CLUMP_RATIO * singles(res)) {
          ppm = pre.pxPerMm;
          ({ frame, res } = alt);
          measured = measureScale(res.pieces, ppm, pitch, share);
        }
      }
    }
  }
  timings.scale = performance.now() - t; // includes the second detection when the zoom was wrong
  if (measured) {
    if (Math.abs(measured / ppm - 1) > RESCALE_LIMIT) {
      // Far off: detect again (size gates and the wall model depend on the scale).
      ppm = measured;
      ({ frame, res } = find(ppm));
      const again = measureScale(res.pieces, ppm, pitch, share);
      if (again && Math.abs(again / ppm - 1) <= RESCALE_LIMIT)
        (({ frame, res } = { frame: scaleFrame(W, H, again), res: rescale(res, ppm / again) }), (ppm = again));
    } else {
      res = rescale(res, ppm / measured);
      ppm = measured;
      frame = scaleFrame(W, H, ppm);
    }
  }
  // The second look for pale pieces (M10 part 4, src/cv/surfaces.ts), left until the scale is right.
  const look = (r0: FindResult): FindResult => {
    const t4 = performance.now();
    const r: FindResult = { ...r0, ...r0.second?.(), second: undefined };
    timings.second = (timings.second ?? 0) + performance.now() - t4;
    return r;
  };
  res = look(res);
  if (res.rough) {
    // On a rough table the first outlines are too small or too big, and so was the scale: measured again from the ones by their rims.
    const byRims = (r: FindResult) => {
      const rims = r.pieces.filter((p) => p.rimOnly);
      return measureScale(rims.length >= SEG.rimMany ? rims : r.pieces, ppm, pitch, share);
    };
    let again = byRims(res);
    // And looked for again at that scale: a rim search goes by a piece's size (M10 part 12: 12 of 15 pieces at 9 px/mm, all at the 8.3 measured then).
    if (again && !measured && Math.abs(again / ppm - 1) > ROUGH_AGAIN && Math.abs(again / ppm - 1) <= RESCALE_LIMIT) {
      const alt = look(find(again).res);
      if (singles(alt) >= singles(res)) {
        res = alt;
        ppm = again;
        again = byRims(res);
      }
    }
    if (again && Math.abs(again / ppm - 1) <= RESCALE_LIMIT) {
      res = rescale(res, ppm / again);
      ppm = again;
      frame = scaleFrame(W, H, ppm);
    }
  }
  const guessed = !measured && Boolean(res.rough);
  let paleScale = false;
  if (!measured) {
    // Still no scale. A photo of pale pieces only: the weak outlines, now that all are there.
    let weak = measureScale(res.pieces, ppm, pitch, share, true);
    if (weak && weak / ppm > 1 + RESCALE_LIMIT) {
      // Far off (a phone held closer than usual): detect again, as above.
      const alt = look(find(weak).res);
      const again = measureScale(alt.pieces, weak, pitch, share, true);
      if (again) (({ res, ppm } = { res: alt, ppm: weak }), (weak = again));
    }
    paleScale = weak !== null && Math.abs(weak / ppm - 1) <= RESCALE_LIMIT;
    if (weak && paleScale) {
      res = rescale(res, ppm / weak);
      ppm = weak;
    } else {
      // Something else than loose pieces: what the second look found much smaller than one is a bit of it (IMG_9128: 11 of them).
      res = { ...res, pieces: res.pieces.filter((p) => !p.byEdge || p.areaMm2 >= PART_OUTLINE.minShare * pieceAreaMm2) };
    }
    frame = scaleFrame(W, H, ppm);
  }
  // With the scale settled: a "touching pieces" blob that reads as ONE clean piece of a piece's size
  // is one piece (a single piece with long knobs at both ends comes out too long; owner's IMG_9276,
  // 2026-11-08: 4 single pieces were "touching"). Done here, after the scale checks, which rely on
  // whole pieces showing as clumps when the first scale guess is too small (IMG_9245).
  // Then (M10 part 1, src/cv/splitClumps.ts): false pieces on the built picture dropped, single pieces
  // still flagged as touching checked against the local piece size (a tilted photo), touching pieces
  // split, and how many pieces each blob left touching holds; after the scale checks for the same
  // reason. Also for a detection redone at the scale registration measured (below).
  let finish: Refined['finish'] = () => res.pieces;
  const settle = (r: FindResult): FindResult => {
    const side = Math.sqrt(pieceAreaMm2);
    const pieces = r.pieces.map((p) =>
      p.flags.clump && !p.flags.cut && oneCleanPiece(p, side, pieceAreaMm2) ? { ...p, flags: { ...p.flags, clump: false } } : p,
    );
    const t3 = performance.now();
    const refined = refineClumps(rgba, pieces, { regions: r.regions, pieceAreaMm2 });
    finish = (instead) => {
      const t6 = performance.now();
      // Cut out of a group, a coin is no piece either (notPieces.ts).
      const isCoin = (p: FoundPiece) => !p.flags.clump && (r.coins ?? []).some((c) => shareOn(p.outlineImg, c) >= NOT_PIECE.mostly);
      const all = refined.finish(instead).filter((p) => !isCoin(p));
      timings.refine! += performance.now() - t6;
      return all;
    };
    timings.refine = (timings.refine ?? 0) + performance.now() - t3;
    return { ...r, pieces: refined.pieces };
  };
  res = settle(res);
  // Not placed on the catalog: no pieces, but the assembled areas stay (in this photo's own frame),
  // so a photo of the finished puzzle taken after loose pieces were scanned is still recognised as
  // one (M7 part 4: it can't be matched to the loose pieces; its areas were dropped, so the finished
  // check never ran and the owner couldn't update the puzzle photo). The pieces found at the scale
  // settled above are kept aside (`unplaced`), not those of a detection redone at the scale of a
  // match that then failed.
  const settled = res.pieces;
  const settledPxPerMm = ppm;
  // The "?" (M10 part 5, src/cv/outlineCheck.ts): for an outline that misses a part or is a guess, whatever its colour. Last of all:
  // until here `weak` means a pale piece, which the scale, the tilt and the splitting leave out. It still does where that can't be told
  // (no second look on this table, a piece lying on something else).
  const marked = (all: FoundPiece[]): FoundPiece[] => {
    if (!res.check) return all;
    const t5 = performance.now();
    const doubt = res.check.doubtful(all, Math.sqrt(pieceAreaMm2) * ppm);
    timings.check = performance.now() - t5;
    return all.map((p, i) => (doubt[i] === null || p.flags.part ? p : withDoubt(p, doubt[i]!)));
  };
  const empty = (): ScanMarkerlessResult => ({
    pieces: [],
    regions: res.regions,
    photoToCatalog: null,
    imgToCatalog: null,
    registered: false,
    isNewFrame: false,
    paleScale,
    guessed,
    pxPerMm: null,
    inliers: 0,
    rmsMm: 0,
    confidence: 0,
    timings: { ...timings, total: performance.now() - T0 },
    unplaced: settled,
    unplacedPxPerMm: settledPxPerMm,
  });

  if (!onTable.length) {
    // The first photo defines the frame. Undo the phone's small tilt, measured from how piece
    // sizes change across the photo (nearer pieces look bigger), so the frame is metric.
    // (Before touching pieces are split: the parts' areas are only as good as the cut. Without those found by their
    // edges, whose outlines run along the cut line, a little outside the print.)
    const Hr =
      levelFromSizes(
        res.pieces.filter((p) => !p.byEdge),
        { W, H, zoom: opts.zoom, pxPerMm: ppm },
      ) ?? IDENTITY;
    const all = finish((_, split) => split());
    const pieces = marked(
      flagPartOutlines(
        all.map((p) => mapPiece(p, Hr)),
        localPieceArea(all),
      ),
    );
    timings.total = performance.now() - T0;
    return {
      pieces,
      regions: res.regions.map((g) => mapRegion(g, Hr)),
      photoToCatalog: Hr,
      imgToCatalog: mulH(Hr, frame.imgToMm),
      registered: true,
      isNewFrame: true,
      paleScale,
      guessed,
      pxPerMm: ppm,
      inliers: 0,
      rmsMm: 0,
      confidence: 1,
      timings,
    };
  }

  const register = (pieces: FoundPiece[]): Registration | null => {
    const t2 = performance.now();
    const r = registerPieces(pieces, onTable, { pitchMm: pitch });
    timings.register = (timings.register ?? 0) + performance.now() - t2;
    return r;
  };
  let reg = register(res.pieces);
  if (!reg) return empty();
  if (Math.abs(reg.scale - 1) > RESCALE_LIMIT) {
    // The scale estimate was off: detect again at the scale registration measured.
    ppm = ppm / reg.scale;
    ({ frame, res } = find(ppm));
    res = settle(look(res));
    const again = register(res.pieces);
    if (!again) return empty();
    reg = again;
  }
  const Hc = reg.photoToCatalog;
  const imgToCatalog = mulH(Hc, frame.imgToMm);
  const known = knownSpots(onTable, imgToCatalog);
  const bare = res.check?.empty(known.map((k) => k.outline));
  const gone = bare && known.filter((_, i) => bare[i]).map((k) => k.piece.id);
  const all = finish((p, split) => besideKnown(p, split, known, Hc));
  const pieces = marked(
    flagPartOutlines(
      all.map((p) => mapPiece(p, Hc)),
      localPieceArea(all),
    ),
  );
  t = performance.now();
  timings.total = t - T0;
  return {
    pieces,
    gone,
    regions: res.regions.map((g) => mapRegion(g, Hc)),
    photoToCatalog: Hc,
    imgToCatalog,
    registered: true,
    isNewFrame: false,
    paleScale,
    guessed,
    pxPerMm: ppm / reg.scale,
    inliers: reg.inliers.length,
    rmsMm: reg.rmsMm,
    confidence: reg.confidence,
    timings,
  };
}

/** Minimum number of whole pieces for levelFromSizes to trust the size gradient. */
export const LEVEL_MIN_PIECES = 30;

/**
 * Tilt from piece sizes (no markers, no gravity): seen through a tilted camera, the table's
 * scale changes across the photo, image area ∝ (n · ray)³ with n the table normal in camera
 * coordinates and ray = (x, y, 1) the normalised image direction. A robust fit of
 * log(area) = c + β·(tabs − blanks) + 3 (a x + b y) over whole pieces gives n ≈ (a, b, 1); the
 * returned homography (provisional mm → levelled mm, scale kept at the image centre) rotates the
 * view to face the table squarely.
 *
 * The β term (FS4, review 2026-11-11): a piece's own area differs by its knobs (each tab adds, each
 * blank takes away, log-area sd 11 % on the synthetic pieces, 1.4 % once (tabs − blanks) is
 * accounted for) and ~40 pieces don't average that out: the knob-blind fit was worse than no
 * levelling on 7 of 8 near-flat 48-piece photos. With the knob term, fitted jointly per photo on the
 * pieces whose shape reads cleanly (readShape quality ≥ READ_OK, no unsure side), the marker-free
 * later-photo error (cv-markerless-accuracy, median / p95 mm) went test48 1.34 / 4.05 → 0.49 / 1.52,
 * val48 1.31 / 3.83 → 0.52 / 1.91, test300 0.72 / 1.95 → 0.40 / 1.06, val300 0.65 / 2.02 → 0.60 / 1.42.
 * With fewer than LEVEL_MIN_PIECES such pieces it falls back to the knob-blind fit over all whole
 * pieces. β is fitted per photo, not fixed: the owner's real pieces measured 0.042 ± 0.007 (114
 * reads on the coin photos IMG_9263/9264/9274–9277) against ~0.058 on the synthetic ones.
 * Known bias: on found outlines the fit reads ~0.8 × the true tilt (truth outlines: within 0.3°;
 * IMG_9224's assembled frame comes out square at ~1.2 ×). Not corrected: a fixed 1.2 × gain made
 * 4 of 20 synthetic 48-piece photos worse and depends on how outlines are traced.
 *
 * Null with fewer than LEVEL_MIN_PIECES whole pieces, when the fit is singular, or when the tilt it
 * finds is below 0.1° (nothing to correct) or above 12° (not held flat, or a nonsense fit). There is
 * no significance test: a χ² gate did not help on the synthetic sets (review 2026-11-11).
 */
export function levelFromSizes(pieces: FoundPiece[], o: { W: number; H: number; zoom: number; pxPerMm: number }): Mat3 | null {
  const K = nominalIntrinsics(o.W, o.H, o.zoom);
  const k = o.pxPerMm / K.f; // provisional mm → normalised image coords (origin at the centre)
  const whole = pieces.filter((p) => !p.flags.cut && !p.flags.clump && !p.flags.weak && p.areaMm2 > 0);
  if (whole.length < LEVEL_MIN_PIECES) return null;
  const all = whole.map((p) => ({ x: p.centreMm[0] * k, y: p.centreMm[1] * k, l: Math.log(p.areaMm2), t: 0 }));
  // Tabs − blanks of each cleanly read piece (readShape: 4–27 ms for a whole overview).
  const read: typeof all = [];
  whole.forEach((p, i) => {
    const rd = readShape(p.outlineMm, null);
    if (!rd || rd.quality < READ_OK || rd.sides.some((sd) => sd.kind === 'unsure')) return;
    read.push({ ...all[i]!, t: rd.sides.filter((sd) => sd.kind === 'tab').length - rd.sides.filter((sd) => sd.kind === 'blank').length });
  });
  const knobs = read.length >= LEVEL_MIN_PIECES;
  let pts = knobs ? read : all;
  // Unknowns: c, a, b (and β with knobs). Least squares l = c + 3a x + 3b y (+ β t), trimmed at 2.5 MAD.
  const row = (p: (typeof all)[number]) => (knobs ? [1, 3 * p.x, 3 * p.y, p.t] : [1, 3 * p.x, 3 * p.y]);
  let sol: number[] | null = null;
  for (let iter = 0; iter < 3; iter++) {
    const m = knobs ? 4 : 3;
    const A = Array.from({ length: m }, () => new Array<number>(m).fill(0));
    const r = new Array<number>(m).fill(0);
    for (const p of pts) {
      const v = row(p);
      for (let i = 0; i < m; i++) {
        r[i]! += v[i]! * p.l;
        for (let j = 0; j < m; j++) A[i]![j]! += v[i]! * v[j]!;
      }
    }
    sol = solveN(A, r);
    if (!sol) return null;
    const res = pts.map((p) => p.l - row(p).reduce((acc, v, i) => acc + v * sol![i]!, 0));
    const mad = median(res.map((e) => Math.abs(e))) * 1.48 || 1e-6;
    const kept = pts.filter((_, i) => Math.abs(res[i]!) < 2.5 * mad);
    if (kept.length === pts.length || kept.length < LEVEL_MIN_PIECES) break;
    pts = kept;
  }
  if (!sol) return null;
  const a = sol[1]!;
  const b = sol[2]!;
  const tilt = Math.atan(Math.hypot(a, b));
  // Beyond ~12° the phone wasn't held flat (or the fit is nonsense): don't "correct".
  if (tilt > (12 * Math.PI) / 180 || tilt < 0.002) return null;
  // Rotation R with third row n = (a, b, 1)/|·| (Rodrigues about n × e_z).
  const nz = 1 / Math.hypot(a, b, 1);
  const n = [a * nz, b * nz, nz];
  const ax = [n[1]!, -n[0]!, 0];
  const al = Math.hypot(ax[0]!, ax[1]!);
  const ux = ax[0]! / al;
  const uy = ax[1]! / al;
  const c = Math.cos(tilt);
  const s = Math.sin(tilt);
  const C = 1 - c;
  const R = [c + ux * ux * C, ux * uy * C, uy * s, uy * ux * C, c + uy * uy * C, -ux * s, -uy * s, ux * s, c];
  // R maps n to e_z? Check the third row; flip the angle if needed.
  const Rn = R[6]! * n[0]! + R[7]! * n[1]! + R[8]! * n[2]!;
  const Rf = Rn > 0.999 ? R : [c + ux * ux * C, ux * uy * C, -uy * s, uy * ux * C, c + uy * uy * C, ux * s, uy * s, -ux * s, c];
  // provisional mm → normalised → levelled → mm, keeping the scale at the image centre (1/n_z).
  const S: Mat3 = [k, 0, 0, 0, k, 0, 0, 0, 1];
  const Sinv: Mat3 = [1 / k, 0, 0, 0, 1 / k, 0, 0, 0, 1];
  const Hn = mulH(Sinv, mulH(Rf, S));
  // Normalise so the image centre stays put and its local scale is 1.
  const o0 = applyH(Hn, [0, 0]);
  const o1 = applyH(Hn, [1, 0]);
  const o2 = applyH(Hn, [0, 1]);
  const sc = Math.sqrt(Math.abs((o1[0] - o0[0]) * (o2[1] - o0[1]) - (o1[1] - o0[1]) * (o2[0] - o0[0])));
  return mulH([1 / sc, 0, -o0[0] / sc, 0, 1 / sc, -o0[1] / sc, 0, 0, 1], Hn);
}

function median(v: number[]): number {
  const s = [...v].sort((x, y) => x - y);
  return s[s.length >> 1] ?? 0;
}

function quantile(v: number[], q: number): number {
  return [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))]!;
}

function solve3(A: number[][], b: number[]): number[] | null {
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k < 4; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return [M[0]![3]! / M[0]![0]!, M[1]![3]! / M[1]![1]!, M[2]![3]! / M[2]![2]!];
}

/** Solves A x = b (n × n) by Gauss–Jordan with partial pivoting; null when singular. */
function solveN(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((r, i) => r[n]! / r[i]!);
}

/**
 * Photo px per mm AT THE IMAGE CENTRE from the single pieces found at `ppm` (provisional mm,
 * origin at the image centre): single pieces (not cut, not clumps, not weak, near-square) near
 * the mode of log-area (±0.5, which drops fragments and unflagged pairs), then a trimmed
 * least-squares plane log(area) = c + a·x + b·y — a tilted phone sees nearer pieces bigger, so
 * the mode alone would follow wherever most pieces lie. c ↔ pitch² (a piece's area ≈ its cell's).
 * Null with fewer than 5 single pieces. `weak`: weak ones count too (see WEAK_SCALE).
 */
export function measureScale(pieces: FoundPiece[], ppm: number, pitchMm: number, areaShare = 1, weak = false): number | null {
  const singles = pieces.filter(
    (p) =>
      !p.flags.cut &&
      !p.flags.clump &&
      (weak || !p.flags.weak) &&
      p.areaMm2 > 0 &&
      Math.max(p.sizeMm[0], p.sizeMm[1]) / Math.max(1e-6, Math.min(p.sizeMm[0], p.sizeMm[1])) <= 1.6,
  );
  if (singles.length < 5) return null;
  const logs = singles.map((p) => Math.log(p.areaMm2));
  const lo = Math.min(...logs);
  const nb = Math.ceil((Math.max(...logs) - lo) / 0.04) + 1;
  const hist = new Float64Array(nb);
  for (const v of logs) hist[Math.floor((v - lo) / 0.04)]!++;
  let peak = 0;
  let best = -1;
  for (let i = 0; i < nb; i++) {
    let v = 0;
    for (let d = -3; d <= 3; d++) if (i + d >= 0 && i + d < nb) v += hist[i + d]! * (4 - Math.abs(d));
    if (v > best) {
      best = v;
      peak = i;
    }
  }
  const mode = lo + (peak + 0.5) * 0.04;
  // Coordinates scaled to ~±1 over the photo for a well-conditioned fit.
  const span = Math.max(1, ...singles.map((p) => Math.hypot(p.centreMm[0], p.centreMm[1])));
  let pts = singles.map((p, i) => ({ x: p.centreMm[0] / span, y: p.centreMm[1] / span, l: logs[i]! })).filter((q) => Math.abs(q.l - mode) < 0.5);
  if (pts.length < 5) return null;
  if (weak && pts.length < Math.max(WEAK_SCALE.minPieces, WEAK_SCALE.minShare * pieces.filter((p) => !p.flags.cut && !p.flags.clump).length)) return null;
  const all = pts;
  let c = mode;
  for (let iter = 0; iter < 3; iter++) {
    const fit = pts.length >= 12 ? planeFit(pts) : null;
    const f = fit ?? [median(pts.map((q) => q.l)), 0, 0];
    c = f[0]!;
    const off = (q: (typeof pts)[number]) => q.l - (f[0]! + f[1]! * q.x + f[2]! * q.y);
    if (weak) c += quantile(all.map(off), WEAK_SCALE.upper);
    const res = pts.map(off);
    const mad = median(res.map(Math.abs)) * 1.48 || 1e-6;
    const kept = pts.filter((_, i) => Math.abs(res[i]!) < 2.5 * mad);
    if (kept.length === pts.length || kept.length < 5) break;
    pts = kept;
  }
  return ppm * Math.sqrt(Math.exp(c) / (areaShare * pitchMm * pitchMm));
}

function planeFit(pts: Array<{ x: number; y: number; l: number }>): number[] | null {
  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const r = [0, 0, 0];
  for (const p of pts) {
    const v = [1, p.x, p.y];
    for (let i = 0; i < 3; i++) {
      r[i]! += v[i]! * p.l;
      for (let j = 0; j < 3; j++) A[i]![j]! += v[i]! * v[j]!;
    }
  }
  return solve3(A, r);
}

/** Rescales a result's mm outputs by k (the provisional frame is linear about the image centre). */
function rescale<T extends Pick<FindResult, 'pieces' | 'regions' | 'second'>>(r: T, k: number): T {
  const sc = (v: number[]) => v.map((x) => x * k);
  const one = (p: FoundPiece): FoundPiece => ({
    ...p,
    outlineMm: sc(p.outlineMm),
    centreMm: [p.centreMm[0] * k, p.centreMm[1] * k],
    areaMm2: p.areaMm2 * k * k,
    sizeMm: [p.sizeMm[0] * k, p.sizeMm[1] * k],
    ...(p.apart && { apart: p.apart.map(one) }),
  });
  return {
    ...r,
    pieces: r.pieces.map(one),
    regions: r.regions.map((g) => ({ ...g, outlineMm: sc(g.outlineMm), areaMm2: g.areaMm2 * k * k })),
    second: r.second && (() => rescale(r.second!(), k)),
  };
}

/** A blob up to 1.6 × a piece's area whose outline reads as one clean piece with sides about a piece long. */
function oneCleanPiece(p: FoundPiece, sideMm: number, areaMm2: number): boolean {
  if (p.areaMm2 > 1.6 * areaMm2) return false;
  const rd = readShape(p.outlineMm, null);
  return Boolean(
    rd?.kind &&
    rd.quality >= READ_OK &&
    rd.sides.every((sd) => sd.lengthMm > 0.75 * sideMm && sd.lengthMm < 1.25 * sideMm && Math.max(sd.outMm, sd.inMm) < 0.55 * sd.lengthMm),
  );
}
