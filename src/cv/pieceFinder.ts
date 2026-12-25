/**
 * Piece finding (segmentation) for overview and close-up photos on the owner's white glossy table
 * (PLAN §3.3 "Segmentation", RESEARCH §6 and its "Update 2026-11-06": no mat, hand-held phone).
 *
 * Method, in order:
 *  1. Shrink the photo (exact area average, plain JS) to ~3 px/mm for detection, keeping the
 *     darkest photo pixel under each small pixel too (thin cut edges and contact shadows survive).
 *     The 12 MP photo itself never enters OpenCV's WebAssembly memory.
 *  2. Lighting field: the table's colour at every point, fitted on table pixels of THIS photo
 *     (tableModel.ts estimateField; gradient, vignetting, hand/phone shadow, white balance). The
 *     empty-table model, when there is one, only steers which colour is "the table".
 *  3. Shadow-aware distance (Horprasert 1999): per pixel the brightness ratio α = I·E / E·E against
 *     the field E and the colour distortion |I − αE| / (α|E|). Classes: strong / weak piece
 *     (coloured, or darker than any shadow), shadow-like (the table's colour, darker), pale (a
 *     little brighter than the table, or consistently a little off its colour, over ~1 mm), glare
 *     (well above the field and colourless, or blown out where the table is not), table.
 *  4. Hysteresis: weak/pale pixels are kept when connected to strong ones (or a piece-sized blob).
 *  5. Grey print: shadow-like pixels farther than 3.5 mm from the table and 1.5 mm from coloured
 *     print can't be a cast shadow (those are thin bands next to pieces): they are print.
 *  6. Pale pieces: the cut edge, contact shadow, side shadow and visible wall form a dark ring on
 *     the white table; enclosed regions are added when they look like print (pale pixels) or
 *     border at most one piece (a table island between pieces borders several).
 *  7. Morphology, hole filling, marker-card masking (cards known from the map + homography).
 *  8. Blobs: fragments of one piece (a near-white band splits its print) are joined when the
 *     union is still piece-sized; per-piece closing and hole filling. Size gate in mm² relative
 *     to the expected piece area (median of this photo, prior 345 mm² = a Ravensburger 1000 cell).
 *     Flags: `cut` (image edge or marker card), `glare` (glare next to or inside), `clump` (too
 *     big, or big and not solid: "spread these apart"), `weak` (little strong contrast).
 *  9. Outline at full resolution (traceOutline): sub-pixel edge where the pixel is half-way
 *     between the local piece colour and the local background colour (unbiased for any contrast;
 *     falls back to the small mask for pale-on-white). The blob is the printed top face plus the
 *     cardboard wall the camera sees on the side facing the photo centre (RESEARCH §4); the wall's
 *     direction and width come from the camera pose (marker homography + 2.1 mm thickness), so it
 *     is removed by eroding along that direction only.
 * 10. Table coordinates through the TOP-plane homography (table plane raised by the piece
 *     thickness), so centres don't drift outward with parallax.
 *
 * Accuracy, speed and memory on the synthetic sets: see test/unit/cv-piece-accuracy.test.ts and
 * the M2 report. Every OpenCV object is created in a scope and freed (cvCounters.liveScoped
 * returns to 0); the entry point runs under cvGuard.
 */
import { cvGuard, type Cv } from './loadCv';
import { withScope, type CvScope } from './scope';
import { readShape, READ_OK } from './shapeRead';
import { checkMaps, emptySpots, judgeOne, judgeOutlines, label, shrunk, tableColour, type CheckMaps, type Outlined } from './outlineCheck';
import { learnColours, REDRAW, redrawOutline, type DrawMaps } from './redrawOutline';
import { hullArea, RIMS, rimPieces, type RimPiece } from './rimPieces';
import { acrossEdge, bareTable, coinsAt, isOnCoin, isRound, lineDepth, quantile, type Disc } from './notPieces';
import {
  closedAreas,
  markBuilt,
  near,
  pieceSurfaces,
  plainThings,
  smoothTable,
  softShare,
  SURF,
  tableFlow,
  type PlainThings,
  type SmoothTable,
} from './surfaces';
import type { PixelBuffer } from './frameAnalyser';
import {
  DETECT_PX_PER_MM,
  GLARE_GAIN,
  cardPolygonsMm,
  estimateField,
  fieldRow,
  fillPolygons,
  inPoly,
  polygonBox,
  rgbToLab,
  shrinkRgb,
  sortingAreaMm,
  tableChroma,
  tableToSmall,
  fieldNoise,
  type LightField,
  type SmallRgb,
} from './tableModel';
import { applyH, invertH, mulH } from '../geo/homography';
import { nominalIntrinsics, poseFromHomography } from '../geo/pose';
import type { Mat3, MarkerMap, PieceFlags, TableModel, Vec2 } from '../project/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mat = any;

export interface FoundPiece {
  /** Top-face outline in photo px (flat x, y; OpenCV pixel convention). */
  outlineImg: number[];
  /** Same outline in table mm (absolute, piece-top plane mapped down onto the table). */
  outlineMm: number[];
  centreMm: Vec2;
  /** Angle of the outline's minimum-area rectangle, −45…45° (clockwise on screen). */
  angleDeg: number;
  areaMm2: number;
  /** Size of that rectangle along its own axes [along angleDeg, across] (mm). */
  sizeMm: Vec2;
  /** Mean colour of the printed face (CIE Lab), white-balanced against the table (table = neutral L≈96). */
  meanLab: [number, number, number];
  /** 8-bin hue histogram (Lab hue, weighted by chroma), sums to 1 (all 0 for a grey piece). */
  hueHist: number[];
  /** Bounding box of outlineImg [x, y, w, h] (photo px). */
  bboxImg: [number, number, number, number];
  flags: PieceFlags;
  /** Confidence 0–1 (contrast and shape plausibility). */
  score: number;
  // M10 split: where a piece cut from touching pieces was cut.
  /** Only on pieces cut apart (flags.split): points along the cut, photo px (flat x, y). */
  cutImg?: number[];
  /**
   * Found by the second look (SEG.secondLook). Its outline follows the dark cut line where the print
   * can't be told from the table, so the size of a piece is not measured from it (src/cv/splitClumps.ts).
   */
  byEdge?: boolean;
  /**
   * The piece as it was found first, when the second look drew its outline anew because it missed a part or took in something else
   * (redrawOutline.ts). The size of a piece is still measured from that one (splitClumps.ts).
   */
  redrawn?: FoundPiece;
  /** Found by its rim among others (rimLook): the size of a piece is not measured from it either, so that touching pieces are cut as before… */
  byRim?: true;
  /** …but from the outline that it takes the place of. */
  first?: FoundPiece;
  /** …where the looks before had found no single piece. At a wrong scale there are such "pieces", too (scanFreePixels.ts). */
  rimOnly?: true;
  /** What is left of touching pieces when those that can be told apart are taken out (rimLook): not to be cut by its shape. */
  rest?: true;
  /** Only on touching pieces: the pieces found in them by their rims and what is left then, for when they can't be cut by their shape. */
  apart?: FoundPiece[];
}

/** Glare mask at detection resolution: pixel (x, y) ↔ photo ((x + 0.5)·factor − 0.5, …). */
export interface GlareMask {
  width: number;
  height: number;
  factor: number;
  /** 1 = glare. */
  data: Uint8Array;
}

/** A blob much bigger than a piece (an assembled area, or a non-piece object), or a piece-sized blob whose shape is not a piece's. */
export interface FoundRegion {
  kind: 'assembled' | 'object';
  /** OUTER outline in photo px (traced at detection resolution, flat x, y); holes (table seen inside an assembled frame) are not represented. */
  outlineImg: number[];
  /** Same outline in table mm. */
  outlineMm: number[];
  /** Area inside the outer outline (mm²). */
  areaMm2: number;
  /** Only a part of a box, whose own outline is another region (its side, a letter on it): nothing to show. */
  part?: true;
}

export interface FindResult {
  pieces: FoundPiece[];
  /** Assembled areas and objects on the table (not pieces; never counted as pieces). */
  regions: FoundRegion[];
  /** Share of the visible sorting area (or, without a map, of the table) under glare. */
  glareShare: number;
  glareMaskImg?: GlareMask;
  timings: Record<string, number>;
  /** With `secondLater`: the same result after the second look. Holds the photo's masks: call it once, then drop it. */
  second?: () => SecondLook;
  /** With `secondLater`, once `second` has run: see SecondLook. */
  check?: OutlineCheck;
  /** The same: see SecondLook. */
  rough?: boolean;
  coins?: Disc[];
}

/** What the second look's maps tell once the scan has settled (outlineCheck.ts). Lengths and outlines in photo px. */
export interface OutlineCheck {
  /**
   * Which of the photo's outlines are wrong: true, false, or null = can't be told (also for touching pieces, those cut off by the
   * photo's edge, and those judged already: `checked`). `weak` still means a pale piece here. `sidePx`: a piece's side.
   */
  doubtful(pieces: Array<Pick<FoundPiece, 'outlineImg' | 'flags' | 'redrawn'>>, sidePx: number): Array<boolean | null>;
  /** Which known pieces' spots (flat outlines) are empty table. */
  empty(spots: number[][]): boolean[];
}

export interface SecondLook {
  pieces: FoundPiece[];
  regions: FoundRegion[];
  /** For the scan that asked for this look later; missing when the table isn't smooth enough for one. */
  check?: OutlineCheck;
  /** The table isn't smooth: all pieces were looked for by their rims, and outlined better than before. */
  rough?: boolean;
  /** The coins that were found at outlines (photo px): what is cut out of touching pieces later can still be one. */
  coins?: Disc[];
}

/** In photo px. */
export interface KnownPuzzle {
  corners: ReadonlyArray<readonly [number, number]>;
  /** Where something may lie on it, or in its holes: loose pieces are looked for by their rims only there and beside the puzzle. */
  places: Vec2[][];
}

export interface FindOptions {
  imgToTable: Mat3;
  tableToImg: Mat3;
  /** Marker map, or null without printed markers (no card masking; the whole visible table is the sorting area). */
  map: MarkerMap | null;
  table: TableModel | null;
  /** Photo px per table mm near the image centre. */
  pxPerMm: number;
  /** Camera zoom (1 or 2) for the parallax model; guessed from pxPerMm when absent. */
  zoom?: number;
  /** Piece thickness (default 2.1 mm, Ravensburger). */
  thicknessMm?: number;
  /** Expected piece area (mm²) when the photo has too few pieces to measure it (default 345). */
  pieceAreaMm2?: number;
  /** Return the glare mask (default true). */
  withGlareMask?: boolean;
  /**
   * Leave the second look (SEG.secondLook) to the caller, as `FindResult.second`: at a scale that is
   * only a guess it finds "pieces" inside pieces, and the scan would trust that scale (IMG_9277).
   */
  secondLater?: boolean;
  /** A finished puzzle that is known to be in the photo (M10 part 11), so that its own thousand pieces aren't looked for by their rims. */
  puzzle?: KnownPuzzle;
  /** Tests/tuning only: filled with intermediate images (class map, masks, field). */
  debug?: Record<string, unknown>;
}

/** A Ravensburger 1000 cell (17.8 × 19.4 mm): knobs in and out cancel, so ≈ the piece area. */
export const DEFAULT_PIECE_AREA_MM2 = 345;
export const PIECE_THICKNESS_MM = 2.1;
/** Real pieces show a top face of about 79 % of their cell (measured on the owner's photo, 2026-11-07). */
const PIECE_FACE_SHARE = 0.79;

// Pixel classes.
const TABLE = 0;
const SHADOW = 1;
const WEAK = 2;
const STRONG = 3;
const GLARE = 4;
/** A little brighter than the table (near-white print): weak piece evidence. */
const PALE = 5;

/** Thresholds (tuned on val48/val300 only). */
export const SEG = {
  /** Holes bigger than this (× expected piece area) stay open (table seen inside an assembled area). */
  maxHole: 1.5,
  /** Blobs bigger than this (× expected area) are an assembled area or an object, not pieces. */
  regionArea: 4,
  /** …and an assembled area when at least this big (smaller ones are objects: a remote, a coaster). */
  assembledArea: 12,
  /** …and printed: the interquartile range of its brightness (8-bit luma) above this. */
  assembledMinIqr: 20,
  /** Table region: the biggest connected table-like area (and what lies on it); off below this share of the image. */
  tableMinShare: 0.15,
  /** Re-classify with the table region's own noise when it is below this × the whole photo's. */
  renoise: 0.8,
  tableMinAlpha: 0.85,
  /** Closing across pieces when finding the table (mm). */
  tableCloseMm: 30,
  /** Everything inside the table area's convex hull is on the table (a table top is convex). */
  tableConvex: true as boolean,
  /** …for a non-table area there when its open sides (photo edge, hull chord) are at most this × its border with the table (a finished puzzle reaching the photo's edge: 0.2; bays and floor on the owner's other photos: ≥ 0.4). */
  tableEdgeShare: 0.3,
  /** A pale blob is part of an assembled area's print when ≥ gapShare of a ring gapRing × a piece side outside its box is that area (white dress in IMG_9272: 55 %; nothing on the owner's other photos is dropped at 50 %). */
  gapRing: 0.5,
  gapShare: 0.5,
  /** No pale cue within this distance (mm) of the table's edge. */
  tableEdgeMm: 30,
  /** Shape gate for a single piece: solidity above this, or a box this elongated, is an object (a piece with long knobs at both ends reaches ~2.1 on real photos). */
  objectSolidity: 0.94,
  objectAspect: 2.3,
  /** Median membership gradient across the outline (1/mm) below which a blob has no real edge. */
  minEdgeSharp: 0.3,
  /** Weak blobs scoring below this and within this ΔE of the table's white are dropped. */
  minWeakScore: 0.3,
  /** A weak clump with less than this share of strong pixels is an object. */
  weakClumpStrong: 0.1,
  tableLikeDeltaE: 6,
  /** Peeling loose pieces off regions: opening radius (× √expected area) and piece-part size range. */
  peelRadius: 0.22,
  peelPartMin: 0.3,
  peelPartMax: 1.8,
  /** Width of the pre-pass copy for estimatePxPerMm (px). */
  scaleWidth: 1000,
  /** Blobs used for the scale: solidity range and largest box aspect of a single piece. */
  scaleSolidity: [0.62, 0.95] as [number, number],
  scaleAspect: 1.6,
  /** Detection resolution (small image px per mm). */
  detectPxPerMm: DETECT_PX_PER_MM,
  /** …but never more than this many small-image pixels (speed: the phone budget). */
  detectMaxPixels: 6e6,
  /** α below this: a piece whatever its colour (darker than any side shadow). */
  darkStrong: 0.3,
  darkWeak: 0.38,
  /** Darker than this and coloured at all: strong (shadows are colourless). */
  darkColoured: 0.6,
  /** A weak-only blob at least this big (× expected piece area) is kept without strong pixels. */
  weakBlob: 0.25,
  /** Colour distortion (relative to brightness) for strong / weak piece pixels. */
  chromaStrong: 0.09,
  chromaWeak: 0.04,
  /** Colour noise from the surface's median colour distortion (chromaSigma): × this, at least the minimum. */
  chromaSigmaK: 3,
  /** Brightness noise above which the surface counts as grainy (owner's white table ≤ 0.010, box lid and tray 0.028–0.043). */
  grainyNoise: 0.015,
  chromaSigmaMin: 0.006,
  /** Shadow-like pixels joined to print grow into the piece when off the table's colour by this (or × the table's own colour noise). */
  litSideChroma: 0.03,
  litSideTimes: 3,
  litSideCos: 0.9,
  litSideMm: 3,
  /** Darkening (1 − α) that counts as shadow-like ring material, at least. */
  shadowMin: 0.035,
  /** Thin dark line (darkest photo pixel under a small pixel) that counts as ring material, at least. */
  edgeMin: 0.05,
  /** Brighter than the table by this much (3 × 3 mean) = pale print. */
  paleMin: 0.012,
  paleSigmas: 3.5,
  /** Off the table's colour by this much (3 × 3 mean), or this many × the table's own 95th percentile. */
  paleChromaMin: 0.009,
  paleChromaTimes: 3,
  paleChromaVotes: 6,
  /** The "brighter than the table" cue needs headroom: off when the table is this bright (8-bit luma). */
  paleMaxTableY: 238,
  /** Pale areas bigger than this (× expected area) are not print. */
  paleMaxArea: 1.6,
  /** Explain shadow-like runs by the light direction (explainShadows). */
  shadowRuns: true,
  shadowPenumbraMm: 1.0,
  haloSlackMm: 0.2,
  haloRule: false,
  islandRule: true,
  /** …only for runs no longer than a piece (longer ones are the field being off, e.g. near glare). */
  islandMaxMm: 30,
  /** A shadow-like run between two bits of print up to this × the shadow length is shadow (a gap). */
  gapShadowFactor: 1.0,
  /** Grey print: shadow-like pixels farther than this from the table (mm)… */
  greyCoreMm: 3.5,
  /** …on a grainy box lid or tray (no light-direction exception there: brown-on-brown pieces are whole dark patches). */
  greyCoreGrainyMm: 2.5,
  /** …and from coloured print (mm) are print, not shadow. 0 disables. */
  greyFgMm: 1.5,
  /** Grey-print patches bigger than this (× expected area) are a soft shadow, not print. */
  greyMaxArea: 2.5,
  /** 8-bit luma counted as blown out, and the headroom the table needs for that to mean glare. */
  clipY: 250,
  glareHeadroom: 4,
  /** Glare regions survive an opening of this radius (mm) and are at least this big (mm²). */
  glareOpenMm: 0.7,
  glareMinMm2: 25,
  /** No "brighter than the table" cue within this distance (mm) of glare. */
  glareRimMm: 8,
  /** Blob size gate relative to the expected piece area. */
  minArea: 0.35,
  clumpArea: 1.6,
  clumpSolidArea: 1.25,
  clumpSolidity: 0.78,
  /** Longer than this × √(expected area) is not one piece (a piece with knobs is ≤ ~1.5×). */
  clumpLength: 1.9,
  /** Closing (px, small image) applied to the piece ∪ shadow ring before looking for pale interiors. */
  ringClose: 5,
  /** Largest pale interior accepted, relative to the expected piece area. */
  maxInterior: 1.3,
  /** An enclosed region is pale print if this share of it is pale… */
  interiorPale: 0.2,
  /**
   * …or if it borders at most one piece and is at least this big (× expected area). 0.1 was tried
   * (M10, review FS2): +5 synthetic pieces, but on the owner's photos it broke IMG_9245's scale
   * (6.06 → 4.00 px/mm, 23 → 47 "pieces"), added 7 false pieces on IMG_9244's assembled picture and
   * merged two pieces on IMG_9127: kept at 0.3.
   */
  interiorMin: 0.3,
  /**
   * Pale outline stretches snapped to the cut line (snapPale; M10, review FS2). Search ± this (mm); a
   * sample is pale when the print 0.5–0.8 mm inside is within paleSnapDist (RGB) of the table beyond;
   * the valley is at least paleSnapMinDepth (8-bit) deep; runs of at least paleSnapMinRun px move.
   * Only on pale pieces (≥ paleSnapShare of the outline pale), not weak ones, on a smooth table:
   * the review's version (every piece, any surface) gained more on test48 + test300 (markers
   * +11 / −0, marker-free +16 / −0) but moved the owner's tan pieces on IMG_9274–9277 (which-pieces-
   * join and re-identification tests failed), the coin-glare phantom on IMG_9274 (a weak blob) and
   * brown print on IMG_9245's lid. As kept: markers +3 / −0 (recall 94.87 → 94.97 %), marker-free
   * +3 / −0 (94.49 → 94.59 %); every matched outline it moves gains ≥ 0.02 IoU; ×1.02 time.
   */
  paleSnap: true as boolean,
  paleSnapSearchMm: 1.2,
  paleSnapDist: 30,
  paleSnapMinDepth: 5,
  paleSnapMinRun: 6,
  paleSnapShare: 0.35,
  /**
   * White print on a smooth one-colour table (M10 part 2, the owner's skyline puzzle on the cream table,
   * 2026-11-17): near-white pieces are only a little brighter than the table and nearly colourless,
   * so the per-pixel test reads much of them as glare and the rest as faint print; their outlines
   * came out ragged and too small, and the "table-like" rule below then dropped them (21 whole
   * white pieces on IMG_9377). Colour can't tell them from a lamp's reflection (measured: the lamp
   * spot's colour shift per brightness gain, median 0.47, is no smaller than the white pieces' 0.39),
   * but a reflection fades out softly and is bigger than a piece; a white piece is piece-sized and
   * ends in a sharp step to table or shadow. So a connected area that is
   * - brighter than the table by `whiteStepMin` (or `whiteStepSigmas` × the table's noise), or faint
   *   print at least as bright as the table (`whiteWithFaint`: a white piece's bluish parts),
   * - `whiteMinArea`–`whiteMaxArea` × a piece's top face (1.8, not paleMaxArea's 1.6: 1.6 gave +2 on
   *   IMG_9375, −3 on IMG_9380),
   * - solid: at least `whiteCore` of it 2 px or more inside its border (the white outlines drawn on
   *   an app screenshot, shot-9262, reach 0.49; most white pieces are above 0.5),
   * - alone: at most `whiteRingPrint` of the ring `whiteRingPx`–`whiteRingOutPx` px outside it strong
   *   print (a light patch of a printed piece, the Kiss's white dress, has print around it),
   * - with a sharp step: that ring's median brightness gain at most `whiteRingDrop` × its own, and
   *   its own border band (the part less than 2 px inside) still at least `whiteEdgeDrop` × its gain
   *   above the ring (a soft spot's border sits at the threshold whatever its peak, review 2026-11-17),
   * is print (WEAK), and a blob mostly made of it is not dropped as table-like (`whiteKeepShare`),
   * whatever its score: white pieces outlined only in part score near 0 and are real (a score floor
   * of even 0.005 lost 4 of them on the skyline photos; the soft spots such a floor was meant for are
   * stopped by the border-band test). Unlike pale pixels, white-step areas near the table's edge are
   * kept: the step is measured against the ring right next to them,
   * not against the lighting field alone (none of the owner's photos changes either way).
   * Smooth tables only. Hand-counted, one by one: IMG_9375 78 → 105 of 120, IMG_9377 77 → 104,
   * IMG_9380 93 → 112, IMG_9383 83 → 100 of 119; the owner's 11 older counted photos unchanged.
   */
  whiteStep: true as boolean,
  whiteStepMin: 0.03,
  whiteStepSigmas: 3,
  whiteMinArea: 0.3,
  whiteMaxArea: 1.8,
  whiteRingPx: 2,
  whiteRingOutPx: 4,
  whiteRingDrop: 0.35,
  whiteEdgeDrop: 0.5,
  whiteWithFaint: true as boolean,
  whiteCore: 0.5,
  whiteRingPrint: 0.1,
  whiteKeepShare: 0.5,
  /**
   * A lamp's shine on a coloured table (M10 part 3, 2026-11-17). On the cream table the lighting
   * field follows a lamp's reflection only in part, so its middle reads a ≈ 1.06 and c ≈ 0.06
   * against the field, exactly like a white piece (measured on IMG_9375/9377), and it is classed
   * faint print: it joined the pieces in and at it into one big blob, reported as an object (2 dark
   * pieces lost on IMG_9377). A bright area (as for whiteStep)
   * of `shineMinArea`–`shineMaxArea` pieces (the owner's shine spots: 15–24; smaller bright areas at
   * a table's edge are not shine, IMG_9224), not touching a marker card (the only `ignore` this early:
   * the table's own edge is not known yet), at least `shineFaintS` faint print, whose body (closed by
   * `shineClose` px: pieces and scratches inside a shine leave holes; then opened by a square of
   * `shineOpen` × a piece side, wider than one or two touching pieces) is at least `shineBodyMin`
   * pieces and `shineFaint` faint print, with open table on at least `shineFree` of the ring 2–4 px
   * around the closed area (and at least `shineFreeMin` × a piece side of it), and soft there (its
   * border band less than `shineSoft` × its gain above that ring; shine 0.3–0.62, a white piece ≥ 0.5
   * by whiteEdgeDrop, so the shine gets its own limit): the area is shine (GLARE, and 2 in the
   * white/shine marks, so no pale "piece" is filled in inside it). So is "strong print" brighter than
   * the table in its enclosed holes (a reflection's hot middle, far off the table's colour: IMG_9263).
   * Dark pieces in it stay. With `shineParts`, each part sticking out of the body gets the
   * white-step test on its own outer border (ring outside the shine ≥ `shinePartRing` of the whole
   * ring): white pieces at the shine's rim. Not found here, but by the second look (secondLook): a white
   * or pastel piece lying wholly inside the shine, 4 white ones at its rim on IMG_9375, and the pieces in
   * a shine that these tests don't recognise (IMG_9378, 9379, 9381). Tray lids pass these tests too
   * (their white bottom); they have no pieces in them on the owner's photos. As GLARE the shine now
   * counts towards the glare share (the "glare covers part of the table" advice, with markers only)
   * and flags pieces in or beside it as glare (score × 0.7); none of the owner's counts changed.
   */
  shine: true as boolean,
  shineParts: true as boolean,
  shineMinArea: 10,
  shineMaxArea: 60,
  shineFaintS: 0.15,
  shineOpen: 0.7,
  shineClose: 6,
  shineSoft: 0.7,
  shineBodyMin: 1.5,
  shineFaint: 0.3,
  shineFree: 0.3,
  shinePartRing: 0.35,
  shineFreeMin: 6,
  /**
   * Second look (M10 part 4, src/cv/surfaces.ts): on a smooth one-colour table the edges alone tell the table from a piece of the
   * same colour, so the pieces the colour test missed are found by the edge all round them. Only where the smooth area that holds
   * the table covers at least `smoothShare` of the table-coloured pixels: 0.42–0.91 on the owner's smooth tables, ≤ 0.09 on a
   * grainy box lid.
   */
  secondLook: true as boolean,
  smoothShare: 0.35,
  /** An "object" up to this many pieces big may be pieces after all: it goes when `objectCovered` of it turns out to be. */
  secondObject: 3.2,
  objectCovered: 0.5,
  /**
   * An outline without an edge (surfaces.ts softShare) along more than `doubtSoft` of it is doubtful: the second look may put a better
   * one in its place (≤ 0.35 for single pieces, up to 0.52 for a piece with shading stuck to it). It is only shading when it has none
   * along `dropSoft` of it and `dropTable` of its inside is smooth table (0.63–1 and 0.89–0.99 for a table's dark side, IMG_9383, and
   * reflections, IMG_9276): a piece has at least the rim of its cut side in it, however faint (≤ 0.88 on drawn dark tables). A new
   * outline without one along `dropSoft` of it, most of it in the shadow class, is a bit of a hand's shadow.
   */
  doubtSoft: 0.2,
  dropSoft: 0.6,
  dropTable: 0.88,
  /** Touching pieces, or a piece cut off, go when the new ones and the table are this much of them (0.75 and 0.84 on IMG_9383). */
  doubtTable: 0.55,
  /** Found smaller than this (× the expected area): perhaps only half of a piece, looked for again (19 of 1437 outlines on real pieces). */
  secondPart: 0.6,
  /**
   * What the table can't flow into is the rest of a piece just found when it is small (`secondPart`) and more than this share of
   * its border is at that piece (0.38 for its cut side and knobs, IMG_9224).
   */
  secondRest: 0.25,
  /**
   * A new find with more than this share of its border at a built area or a bigger object is a part of that (0.65 for the corner
   * of a pack, IMG_9280; 0 for all 176 real pieces).
   */
  secondBeside: 0.4,
  /**
   * An area bigger than `secondObject` with this much of its outline without an edge is a lamp's shine or a soft shadow with the
   * pieces in it (0.17–0.82 on the owner's photos, over the scales a scan can start from); built areas have ≤ 0.06, a frame on a
   * shaded table 0.19 (IMG_9127), which is also bigger than `softAreaMax` pieces.
   */
  softArea: 0.12,
  softAreaMax: 60,
  /**
   * …if it is the table that is lit or shaded: at least `softAreaTable` of it is open table (≥ 0.34 on the owner's photos, less
   * under a deep shadow; a bottle 0.03, a box lid 0).
   */
  softAreaTable: 0.05,
  /**
   * Print on a plain thing (a box): an outline is on it when `thingShare` of a ring `thingRing` px outside it is, and `thingArea` of its
   * inside lies in the thing's outline (print on the owner's boxes: 105 of 108 all of it; a piece that leans on one: next to nothing). With at least
   * `trayMin` clean outlines, and `trayShare` of all single ones on it, it is a tray or lid with pieces in it: 92 % of real pieces
   * read cleanly, 2 or 3 of 6 to 8 outlines on the front of the owner's box do. Longer than `thingLong` × its width and bigger
   * than a piece, an outline is taken for two touching pieces (2.2–2.3 for a pair, up to 1.6 for a piece). An object with `thingArea` of it
   * in such a thing is a part of that; a thing with `thingJoined` of it in an area of joined pieces is a smooth part of the puzzle.
   */
  thingRing: 7,
  thingShare: 0.4,
  thingLong: 1.8,
  trayMin: 3,
  trayShare: 0.6,
  thingArea: 0.6,
  thingJoined: 0.8,
  /**
   * A clean outline on a box can be print as well (printOn). Letters are ink with the box's own colour (within `printLike`) between the
   * strokes: it is 0.46–0.73 of the inside, whose colour ranges over 149–174 levels. A pale piece can have the colour of what it lies on, too
   * (6 % of the owner's), but ranges over 35 at most then. And a real piece has the dark line of its cut side along a tenth of its edge at
   * least: this share darker than the darker one of its two sides. 97 % of the owner's pieces have it (86 % of the dark ones); the puzzle
   * piece printed on the box beside "1000" never does (0.05–0.19, from the camera's sharpening). Without that line, it is print when
   * `printMin` others on the same box don't read as pieces, and also when it has one flat colour inside (range below `printFlat`; that
   * symbol: 7–15) that isn't dark (`printDark`; it: 124–134) and no piece with that line lies on the same thing. (Almost half of the skyline
   * pieces are that flat, too: only the line tells them.)
   */
  printLike: 14,
  printLetters: 0.3,
  printInk: 70,
  printDepth: 0.22,
  printFlat: 20,
  printDark: 90,
  printMin: 2,
  /** An outline drawn anew (redrawOutline.ts) has at least this share of the old one in it: some had taken in a scratch or some shine. */
  redrawKeep: 0.8,
  /**
   * Pieces by their rims (M10 part 9, rimPieces.ts) where the first two looks leave something open: touching pieces, big things, lids; on a
   * rough or patterned table (no second look there) in all of the photo. Looked at with `rimAround` (× a piece's side) round it.
   */
  rims: true as boolean,
  rimAround: 1,
  /** With a finished puzzle in the photo (FindOptions.puzzle), what is this far beside it (× a piece's side), or lies on it. */
  rimBeside: 0.25,
  /** Touching pieces are at least this big (× a piece): below it is one piece, perhaps with long knobs (splitClumps.ts sorts these out). */
  rimTwo: 1.5,
  /**
   * They are told apart by their rims when all found in them score this, their number is this close to their size (× a piece, for each), and
   * less than `rimRest` of a piece is left over.
   */
  rimSure: 0.5,
  rimCount: 0.3,
  /** A piece found by its rim is one found before when this much of the smaller one lies in the other. */
  rimSame: 0.4,
  /** …and takes its place when it looks this much more like a piece (score, 0–1). */
  rimBetter: 0.08,
  /** It stands for several of them only when these together are at most this big (× the new one). */
  rimBoth: 1.35,
  /**
   * On a rough table, where its colours say that it has ended: a piece only with this score, and this share of its border on bare ground (those
   * in the shadow on IMG_9440 and 9443 0.74 to 0.95, and all of it; a plastic bag beside the box on IMG_9245 0.87 of it at most).
   */
  rimBeyond: [0.7, 0.95] as const,
  /**
   * On a rough table with at least so many pieces by their rims, an old outline that has none stays only when it reads as a piece this well: the
   * touching pieces that the rims miss on IMG_9245 and 9246 have 0.4 to 1, the walls of the box lid on IMG_9440 and 9442 none at all, the letters
   * on the box's side 0.36 at a shape that fits no piece (`rimFit`). Nor does one much smaller than these
   * (`rimSmall`): a hole of the puzzle beside it 0.39, a piece with half its outline on IMG_9245 0.48.
   */
  rimMany: 8,
  rimNone: 0.25,
  rimFit: [0.5, 0.1] as const,
  rimSmall: 0.42,
  /**
   * But whatever has bare ground along this share of its border and an edge this hard (the median step over 2 px, × the brightness) stays: drawn
   * heaps 0.86 and 0.7, a piece on IMG_9246 0.9 and 0.54; a lid's walls and the letters at most 0.7, shadows on a lid at most 0.09, that hole 0.11.
   */
  rimClear: [0.8, 0.2] as const,
  /** On a rough table an old outline is a gap between pieces when this much of it lies in new ones, and this much in these or on the ground. */
  rimGap: [0.2, 0.6] as [number, number],
  /** One in none of these places, but beside them, needs this score (and none at all beside a built puzzle). */
  rimFree: 0.8,
  /** One against a built puzzle, or alone on some thing, has this share of its border on the ground, and at most that against something unknown. */
  rimOpen: 0.78,
  rimUnknown: 0.1,
  /** …and lies in touching pieces, or in a big thing, when this much of it does. */
  rimIn: 0.6,
  /** A thing smaller than this (× a piece) without knobs or hollows (RIMS.filled) is a coin: what shows on it is its own relief. */
  rimCoin: 2.5,
  /** Touching pieces with a bit of ground this big (× a piece) inside them are not told apart by their rims. */
  rimBare: 0.4,
  /** What is left of touching pieces stays when it is at least this big (× a piece); a big thing was a heap when pieces are `rimHeap` of it. */
  rimRest: 0.35,
  rimHeap: 0.5,
  /**
   * A lid or tray beyond the table's edge (lidsBeside): a plain area (edge range at most `lidLevel`) of at least `lidMin` pieces, with something
   * on it that is at least `lidHole` of a piece big and has the plain area all round.
   */
  lidLevel: 12,
  lidMin: 6,
  lidHole: 0.4,
  /** Fragments closer than this (mm) are joined when the union is at most `fragmentUnion` × the expected area. */
  fragmentGapMm: 3,
  fragmentMax: 0.85,
  fragmentUnion: 1.4,
  /** Blobs bigger than `neckSplitArea` × expected are opened with a `neckMm` disc and split when
   * that leaves ≥ 2 parts of at least `neckPartMin` × expected. */
  neckSplitArea: 1.4,
  neckMm: 1.0,
  neckPartMin: 0.4,
  /** Per-piece closing radius (mm): fills near-white inlets narrower than ~2× this. */
  closeMm: 1.3,
  /** …but what it adds is dropped when more than this share of it is plain table (a blank's hollow). */
  addedTableMax: 0.3,
  /** Full-resolution refinement: half-width of the undecided band and the colour averaging σ (mm). */
  refineBandMm: 0.4,
  refineSigmaMm: 0.7,
  /** Membership level of the edge (½ = half-way between piece and background colour). */
  memberLevel: 0.5,
  /**
   * Texture where colour can't tell (pale pieces on the owner's smooth white table, IMG_9276): the
   * print's fine linen texture vs the smooth table. Only on a smooth table and at ≥ textureMinPpm
   * photo px per mm (the texture isn't resolved below). Looked for up to textureMarginMm around the
   * blob; high-pass σ and averaging σ (mm); on when the piece's texture is ≥ textureRatio × the
   * table's; a pixel is textured above max(textureTable × table, textureLevel × piece) (std units);
   * then an opening (mm) removes dust and scratches.
   */
  textureMinPpm: 6,
  textureMarginMm: 2.5,
  textureHpMm: 0.2,
  textureWinMm: 0.25,
  textureRatio: 3,
  textureTable: 2.5,
  textureLevel: 0.65,
  textureOpenMm: 0.4,
  /** High-pass values are capped at this × the piece's typical texture (std). */
  textureCap: 2,
};

export function findPieces(cv: Cv, rgba: PixelBuffer, opts: FindOptions): FindResult {
  return cvGuard(cv, () => withScope((sc) => run(cv, sc, rgba, opts)));
}

interface Geometry {
  tableToImg: Mat3;
  imgToTable: Mat3;
  topToImg: Mat3;
  imgToTop: Mat3;
  /** Photo-px displacement from a table point's image to its raised (top-face) image. */
  wallShift(pImg: Vec2): Vec2;
}

function geometry(W: number, H: number, opts: FindOptions): Geometry {
  const t = opts.thicknessMm ?? PIECE_THICKNESS_MM;
  const zoom = opts.zoom ?? (opts.pxPerMm * (4032 / Math.max(W, H)) > 7 ? 2 : 1);
  const pose = poseFromHomography(opts.tableToImg, nominalIntrinsics(W, H, zoom));
  let topToImg = opts.tableToImg;
  if (pose && pose.heightMm > 5 * t) {
    const k = pose.heightMm / (pose.heightMm - t);
    const [fx, fy] = pose.footMm;
    topToImg = mulH(opts.tableToImg, [k, 0, fx * (1 - k), 0, k, fy * (1 - k), 0, 0, 1]);
  }
  const imgToTop = invertH(topToImg) ?? opts.imgToTable;
  return {
    tableToImg: opts.tableToImg,
    imgToTable: opts.imgToTable,
    topToImg,
    imgToTop,
    wallShift(p) {
      const X = applyH(opts.imgToTable, p);
      const a = applyH(opts.tableToImg, X);
      const b = applyH(topToImg, X);
      return [b[0] - a[0], b[1] - a[1]];
    },
  };
}

function run(cv: Cv, sc: CvScope, rgba: PixelBuffer, opts: FindOptions): FindResult {
  const timings: Record<string, number> = {};
  let t0 = performance.now();
  const lap = (k: string) => {
    const now = performance.now();
    timings[k] = (timings[k] ?? 0) + now - t0;
    t0 = now;
  };
  const T0 = t0;
  const W = rgba.width;
  const H = rgba.height;
  const geo = geometry(W, H, opts);

  // 1. Shrink.
  const factor = Math.max(1, opts.pxPerMm / SEG.detectPxPerMm, Math.sqrt((W * H) / SEG.detectMaxPixels));
  const img = shrinkRgb(rgba, factor);
  const { width: w, height: h } = img;
  const sppm = opts.pxPerMm / factor;
  lap('shrink');

  // Marker cards: ignored for the field (small margin) and a wider zone for the `cut` flag.
  const cardIgnore = new Uint8Array(w * h);
  if (opts.map)
    fillPolygons(
      cardIgnore,
      w,
      h,
      cardPolygonsMm(opts.map, 2).map((p) => tableToSmall(p, geo.tableToImg, factor)),
    );
  const cardZone = new Uint8Array(w * h);
  if (opts.map)
    fillPolygons(
      cardZone,
      w,
      h,
      cardPolygonsMm(opts.map, 4).map((p) => tableToSmall(p, geo.tableToImg, factor)),
    );

  // 2. Lighting field.
  const field = estimateField(img, { pxPerMm: sppm, ignore: cardIgnore, chromaPrior: opts.table ? tableChroma(opts.table) : null });
  lap('field');

  // 3. Classify.
  const alpha = new Float32Array(w * h);
  // Only look for pieces on the table: everything off the largest table-like area (floor, the
  // table's dark edge, things beyond it) counts like a marker card (ignored; touching = cut).
  const white = new Uint8Array(w * h);
  const { cls, onTable } = classifyOnTable(cv, img, field, cardIgnore, sppm, alpha, (opts.pieceAreaMm2 ?? DEFAULT_PIECE_AREA_MM2) * sppm * sppm, white);
  if (onTable) {
    for (let p = 0; p < w * h; p++) if (!onTable[p]) cardZone[p] = 1;
    // Near the table's edge the lighting field is least reliable (it mixes in the floor), so the
    // faint "pale" cues there are not trusted.
    const off = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) off[p] = onTable[p] ? 0 : 1;
    const nearEdge = dilateBox(off, 1, w, h, Math.round(SEG.tableEdgeMm * sppm));
    for (let p = 0; p < w * h; p++) if (nearEdge[p] && cls[p] === PALE) cls[p] = TABLE;
  }
  if (opts.debug) opts.debug.onTable = onTable;
  // All the second look needs of `alpha` (4 bytes a pixel), which a scan would else keep until it has settled on a scale.
  const bright = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) if (alpha[p]! > SEG.tableMinAlpha) bright[p] = 1;
  const shadow = SEG.shadowRuns ? explainShadows(cls, w, h, sppm, cardIgnore) : null;
  if (opts.debug) opts.debug.shadow = shadow && { dir: shadow.dir, lengthMm: shadow.lengthMm, haloMm: shadow.haloMm };
  lap('classify');
  if (opts.debug) Object.assign(opts.debug, { img, field, cls, factor });

  // 4–6. Masks.
  const prior = opts.pieceAreaMm2 ?? DEFAULT_PIECE_AREA_MM2;
  const pieceMask = buildMask(cv, cls, cardZone, w, h, prior * sppm * sppm, sppm, shadow?.explained ?? null, field.noise > SEG.grainyNoise, white);
  lap('masks');
  if (opts.debug) opts.debug.pieceMask = pieceMask;

  // Glare mask (cleaned) and share.
  const glare = withScope((s2) => glareMask(cv, s2, cls, pieceMask, w, h, sppm));
  const area = new Uint8Array(w * h);
  if (opts.map) fillPolygons(area, w, h, [tableToSmall(sortingAreaMm(opts.map), geo.tableToImg, factor)]);
  let areaN = 0;
  let glareN = 0;
  for (let p = 0; p < w * h; p++) {
    if (!area[p] || cardIgnore[p]) continue;
    areaN++;
    if (glare[p]) glareN++;
  }
  if (areaN < 0.05 * w * h) {
    // The photo hardly shows the sorting area (or no usable map): use the whole visible table.
    areaN = 0;
    glareN = 0;
    for (let p = 0; p < w * h; p++) {
      if (cardIgnore[p]) continue;
      areaN++;
      if (glare[p]) glareN++;
    }
  }
  lap('glare');

  // 7–9. Blobs → pieces.
  const prof: BlobCtx['prof'] = { outline: 0, colour: 0, flags: 0 };
  const { puzzle } = opts;
  const ctx: BlobCtx = { prof, rgba, img, field, cls, white, pieceMask, cardZone, cards: Boolean(opts.map), glare, geo, factor, sppm, prior, puzzle, W, H };
  let { pieces, regions, expAt } = withScope((s2) => blobsToPieces(cv, s2, ctx));
  lap('pieces');
  // The second look (M10 part 4), on a table smooth enough for it, and the pieces by their rims (M10 part 9). Its own search for the table
  // is part of it: only the scale a scan settles on pays for it.
  const again = SEG.secondLook
    ? (withCheck: boolean): SecondLook =>
        cvGuard(cv, () => {
          const table = field.noise <= SEG.grainyNoise ? tableByEdges(cv, img, cls, bright, cardIgnore, onTable, sppm, prior * sppm * sppm) : null;
          const look: SecondLook = table
            ? secondLook(cv, ctx, table, pieces, regions, expAt, withCheck)
            : SEG.rims
              ? { ...rimLook(cv, ctx, pieces, regions, expAt, true), rough: true }
              : { pieces, regions };
          return { ...look, ...onlyPieces(cv, ctx, look.pieces) };
        })
    : null;
  if (again && !opts.secondLater) {
    ({ pieces, regions } = again(false));
    lap('second');
  }
  for (const [k, v] of Object.entries(prof)) timings[`pieces.${k}`] = v;
  timings.total = performance.now() - T0;

  const out: FindResult = { pieces, regions, glareShare: areaN ? glareN / areaN : 0, timings };
  if (again && opts.secondLater) out.second = () => again(true);
  if (opts.withGlareMask !== false) out.glareMaskImg = { width: w, height: h, factor, data: glare };
  return out;
}

interface EdgeTable {
  smooth: SmoothTable;
  /** Where the second look may search: 1 = on the table, off the marker cards. */
  allowed: Uint8Array;
  /** The part of it that `tableRegion` had left out. */
  grown: Uint8Array;
}

/**
 * The table by its edges (SEG.secondLook), and its area again with that table counted in: a soft shadow towards the table's
 * edge is too dark for the brightness test, but the smooth table runs on into it. Null when the table isn't smooth.
 */
function tableByEdges(
  cv: Cv,
  img: SmallRgb,
  cls: Uint8Array,
  bright: Uint8Array,
  cards: Uint8Array,
  onTable: Uint8Array | null,
  sppm: number,
  piecePx: number,
): EdgeTable | null {
  const { width: w, height: h } = img;
  const n = w * h;
  const free = new Uint8Array(n);
  for (let p = 0; p < n; p++) free[p] = cards[p] ? 0 : 1;
  const at = (p: number, c: number) => cls[p] === c && (!onTable || onTable[p] !== 0);
  const smooth = smoothTable(
    cv,
    img,
    free,
    (p) => at(p, TABLE),
    (p) => at(p, SHADOW),
    piecePx,
  );
  if (!smooth || smooth.share < SEG.smoothShare) return null;
  const grown = new Uint8Array(n);
  if (!onTable) return { smooth, allowed: free, grown };
  const with2 = cls.slice();
  for (let p = 0; p < n; p++) if (smooth.table[p]) with2[p] = TABLE;
  const wider = tableRegion(cv, with2, (p) => bright[p] === 1, w, h, sppm);
  const allowed = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    if (!free[p]) continue;
    if (onTable[p]) allowed[p] = 1;
    else if (wider?.[p]) allowed[p] = grown[p] = 1;
    if (!allowed[p]) smooth.table[p] = 0;
  }
  return { smooth, allowed, grown };
}

// ---- Classification ------------------------------------------------------------------------------

/**
 * Classify, find the table (or tray / box lid) region, and — when the surface's own noise is
 * clearly lower than the whole photo's (clutter around a tray: clothes, papers, the floor) —
 * classify again with the surface's noise, so the thresholds fit the surface the pieces lie on.
 */
function classifyOnTable(
  cv: Cv,
  img: SmallRgb,
  field: LightField,
  ignore: Uint8Array,
  sppm: number,
  alpha: Float32Array,
  piecePx = 0,
  whiteOut?: Uint8Array,
): { cls: Uint8Array; onTable: Uint8Array | null } {
  const { width: w, height: h } = img;
  const scratch = piecePx > 0 && SEG.whiteStep ? whiteScratch(w * h) : undefined;
  const bright = (p: number) => alpha[p]! > SEG.tableMinAlpha;
  let cls = classify(img, field, ignore, sppm, alpha, piecePx, whiteOut, scratch);
  let onTable = tableRegion(cv, cls, bright, w, h, sppm);
  if (onTable) {
    const off = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) off[p] = ignore[p] || !onTable[p] ? 1 : 0;
    const noise = fieldNoise(img, field, off);
    if (noise < SEG.renoise * field.noise) {
      field.noise = noise;
      cls = classify(img, field, ignore, sppm, alpha, piecePx, whiteOut, scratch);
      onTable = tableRegion(cv, cls, bright, w, h, sppm) ?? onTable;
    }
  }
  return { cls, onTable };
}

/**
 * The brightness noise that sets the colour thresholds. On a smooth white table colour noise
 * follows brightness noise, but a grainy surface (a cardboard box lid, a tray) has a lot of
 * brightness texture and little colour texture: there the colour noise is measured (median colour
 * distortion of surface-bright pixels × `chromaSigmaK`) and used when lower.
 */
function chromaSigma(img: SmallRgb, field: LightField, ignore: Uint8Array, row: Float32Array): number {
  const { width: w, height: h, rgb } = img;
  const sig = field.noise;
  // A smooth table (white or coloured): unchanged.
  if (sig <= SEG.grainyNoise) return sig;
  const hist = new Uint32Array(1000);
  let n = 0;
  for (let y = 0; y < h; y += 3) {
    fieldRow(field, y, w, row);
    for (let x = 0; x < w; x += 3) {
      const p = y * w + x;
      if (ignore[p]) continue;
      const k = p * 3;
      const eR = row[x * 3]!;
      const eG = row[x * 3 + 1]!;
      const eB = row[x * 3 + 2]!;
      const ee = eR * eR + eG * eG + eB * eB;
      const a = (rgb[k]! * eR + rgb[k + 1]! * eG + rgb[k + 2]! * eB) / ee;
      if (Math.abs(a - 1) > 2.5 * sig) continue;
      const dr = rgb[k]! - a * eR;
      const dg = rgb[k + 1]! - a * eG;
      const db = rgb[k + 2]! - a * eB;
      hist[Math.min(999, Math.floor((Math.sqrt((dr * dr + dg * dg + db * db) / ee) / a) * 10000))]!++;
      n++;
    }
  }
  if (n < 500) return sig;
  for (let i = 0, acc = 0; i < 1000; i++) {
    acc += hist[i]!;
    if (acc >= 0.5 * n) return Math.min(sig, Math.max(SEG.chromaSigmaMin, (SEG.chromaSigmaK * (i + 0.5)) / 10000));
  }
  return sig;
}

function classify(
  img: SmallRgb,
  field: LightField,
  ignore: Uint8Array,
  sppm: number,
  alphaOut?: Float32Array,
  piecePx = 0,
  whiteOut?: Uint8Array,
  scratch?: WhiteScratch,
): Uint8Array {
  const { width: w, height: h, rgb, minY, factor } = img;
  const n = w * h;
  const cls = new Uint8Array(n);
  const alpha = new Float32Array(n);
  const chroma = new Float32Array(n);
  /** Direction of each pixel's colour away from the table's (unit RGB vector). */
  const hue = new Float32Array(n * 3);
  const eYs = new Float32Array(n);
  const row = new Float32Array(w * 3);
  const sig = field.noise;
  const shadowLevel = 1 - Math.max(SEG.shadowMin, 3.5 * sig);
  // The darkest of ~factor² photo pixels: its noise is ~factor × the small image's, and biased low.
  const sigPix = sig * Math.max(1, factor);
  const edgeLevel = 1 - Math.max(SEG.edgeMin, (2 + 1.2 * Math.log2(1 + factor * factor)) * sigPix);
  const sigC = chromaSigma(img, field, ignore, row);
  for (let y = 0; y < h; y++) {
    fieldRow(field, y, w, row);
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (ignore[p]) continue;
      const k = p * 3;
      const R = rgb[k]!;
      const G = rgb[k + 1]!;
      const B = rgb[k + 2]!;
      const eR = row[x * 3]!;
      const eG = row[x * 3 + 1]!;
      const eB = row[x * 3 + 2]!;
      const ee = eR * eR + eG * eG + eB * eB;
      const a = (R * eR + G * eG + B * eB) / ee;
      alpha[p] = a;
      if (alphaOut) alphaOut[p] = a;
      const dr = R - a * eR;
      const dg = G - a * eG;
      const db = B - a * eB;
      const d2 = dr * dr + dg * dg + db * db;
      const c = Math.sqrt(d2 / ee) / Math.max(a, 0.15);
      chroma[p] = c;
      // √ of the sum already formed, not Math.hypot: hypot's overflow-safe scaling made it ~30 % of
      // this loop (review 2026-11-10); these values are far from overflow.
      const dl = Math.sqrt(d2) || 1;
      hue[p * 3] = dr / dl;
      hue[p * 3 + 1] = dg / dl;
      hue[p * 3 + 2] = db / dl;
      const Y = (R + 2 * G + B) * 0.25;
      const eY = (eR + 2 * eG + eB) * 0.25;
      eYs[p] = eY;
      // Glare: clearly brighter than the table, or blown out where the table itself is not.
      if ((a > GLARE_GAIN || (Y >= SEG.clipY && eY < SEG.clipY - SEG.glareHeadroom)) && c < 0.06) {
        cls[p] = GLARE;
        continue;
      }
      const cNoise = (1.5 * sigC) / Math.sqrt(Math.max(a, 0.15));
      const cWeak = Math.max(SEG.chromaWeak, 4 * cNoise);
      if (a < SEG.darkStrong || c > Math.max(SEG.chromaStrong, 8 * cNoise) || (a < SEG.darkColoured && c > cWeak)) cls[p] = STRONG;
      else if (a < SEG.darkWeak || c > cWeak) cls[p] = WEAK;
      else if (a < shadowLevel || minY[p]! < edgeLevel * eY) cls[p] = SHADOW;
    }
  }
  // Colour noise of the table itself (its 95th percentile over table-like pixels): real glossy
  // tables mirror coloured things, so the pale-colour cue adapts to what this photo shows.
  const hist = new Uint32Array(500);
  let hn = 0;
  for (let p = 0; p < n; p += 3) {
    if (ignore[p] || cls[p] !== TABLE) continue;
    hist[Math.min(499, Math.floor(chroma[p]! * 5000))]!++;
    hn++;
  }
  let cTable = 0.005;
  for (let i = 0, acc = 0; i < 500 && hn > 100; i++) {
    acc += hist[i]!;
    if (acc >= 0.95 * hn) {
      cTable = (i + 1) / 5000;
      break;
    }
  }
  // Pale print: a little brighter than the table, or a little off its colour, consistently over
  // ~1 mm (3 × 3 mean).
  const paleLevel = 1 + Math.max(SEG.paleMin, SEG.paleSigmas * sig);
  const paleChroma = Math.max(SEG.paleChromaMin, SEG.paleChromaTimes * cTable);
  // The colour test needs most of the 3 × 3 neighbourhood off-colour, so colour bleeding from a neighbouring piece
  // (blur, JPEG chroma subsampling) can't turn the table next to it into "pale print". Shadow-dark
  // pixels are never tested: real shadows are not exactly the table's colour (ambient light is
  // bluer than direct light; the synthetic glare/window sheen whitens them).
  // Near glare the table is brighter than the field by a varying amount (the reflection's soft
  // rim): no "brighter than the table" cue there.
  const nearGlare = dilateBox(cls, GLARE, w, h, Math.round(SEG.glareRimMm * sppm));
  const pale = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      const k = cls[p];
      if (k !== TABLE || ignore[p]) continue;
      let s = 0;
      let nc = 0;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          s += alpha[p + j * w + i]!;
          if (chroma[p + j * w + i]! > paleChroma) nc++;
        }
      if ((s / 9 > paleLevel && eYs[p]! < SEG.paleMaxTableY && !nearGlare[p]) || nc >= SEG.paleChromaVotes) pale[p] = 1;
    }
  for (let p = 0; p < n; p++) if (pale[p]) cls[p] = PALE;
  if (whiteOut) whiteOut.fill(0);
  if (SEG.whiteStep && piecePx > 0 && sig <= SEG.grainyNoise) whiteSteps(cls, alpha, ignore, w, h, sig, piecePx, scratch ?? whiteScratch(n), whiteOut);
  // A lit, shiny side of a piece is lighter than its body, so it reads "shadow-like", but it keeps
  // the piece's colour while a cast shadow keeps the table's: shadow-like pixels joined to piece
  // print and clearly off the table's colour are grown into the piece (owner's glossy pieces
  // under a lamp, 2026-11-07).
  const lowC = sig > SEG.grainyNoise ? Infinity : Math.max(SEG.litSideChroma, SEG.litSideTimes * cTable);
  // Breadth-first, at most `litSideMm` from the print (a lit side is a few mm wide; further
  // growth would leak along shadows between touching pieces).
  const maxSteps = Math.max(1, Math.round(SEG.litSideMm * sppm));
  let queue: number[] = [];
  for (let p = 0; p < n; p++) if (cls[p] === STRONG || cls[p] === WEAK) queue.push(p);
  for (let step = 1; step <= maxSteps && queue.length; step++) {
    const next: number[] = [];
    for (const p of queue) {
      const x = p % w;
      for (const q of [p - 1, p + 1, p - w, p + w]) {
        if (q < 0 || q >= n || (q === p - 1 && x === 0) || (q === p + 1 && x === w - 1)) continue;
        if (cls[q] !== SHADOW || ignore[q] || chroma[q]! <= lowC || alpha[q]! < SEG.darkWeak) continue;
        // …and off it in the same direction as the print next to it (a cast shadow's tint differs).
        if (hue[p * 3]! * hue[q * 3]! + hue[p * 3 + 1]! * hue[q * 3 + 1]! + hue[p * 3 + 2]! * hue[q * 3 + 2]! < SEG.litSideCos) continue;
        // Piece-coloured and joined to print: as good evidence as print itself.
        cls[q] = STRONG;
        next.push(q);
      }
    }
    queue = next;
  }
  return cls;
}

/** Reusable buffers for whiteSteps (one set per classifyOnTable call, ~9 bytes a pixel). */
interface WhiteScratch {
  bright: Uint8Array;
  comp: Int32Array;
  stack: Int32Array;
}

function whiteScratch(n: number): WhiteScratch {
  return { bright: new Uint8Array(n), comp: new Int32Array(n), stack: new Int32Array(n) };
}

/**
 * Chebyshev dilation (r > 0) or erosion (r < 0) of a 0/1 box image, separable, with a running count
 * of ones in the window (the same cost for any r; outside the box counts as 0).
 */
function boxMorph(src: Uint8Array, bw: number, bh: number, r: number): Uint8Array {
  const k = Math.abs(r);
  const full = 2 * k + 1;
  const pass = (inp: Uint8Array, len: number, lines: number, step: number, lineStep: number): Uint8Array => {
    const out = new Uint8Array(bw * bh);
    for (let l = 0; l < lines; l++) {
      const base = l * lineStep;
      let cnt = 0;
      for (let i = 0; i < Math.min(k, len); i++) cnt += inp[base + i * step]!;
      for (let i = 0; i < len; i++) {
        if (i + k < len) cnt += inp[base + (i + k) * step]!;
        if (i - k - 1 >= 0) cnt -= inp[base + (i - k - 1) * step]!;
        out[base + i * step] = r > 0 ? (cnt > 0 ? 1 : 0) : cnt === full ? 1 : 0;
      }
    }
    return out;
  };
  return pass(pass(src, bw, bh, 1, bw), bh, bw, bw, 1);
}

const median = (a: number[]): number => {
  a.sort((u, v) => u - v);
  return a[a.length >> 1]!;
};

/**
 * White print on a smooth table (see SEG.whiteStep): solid, piece-sized areas a little brighter than
 * the table, alone and ending in a sharp step, become WEAK print (glare, pale and table pixels inside
 * them alike); `whiteOut` marks them for onePiece.
 */
function whiteSteps(
  cls: Uint8Array,
  alpha: Float32Array,
  ignore: Uint8Array,
  w: number,
  h: number,
  sig: number,
  piecePx: number,
  scratch: WhiteScratch,
  whiteOut?: Uint8Array,
): void {
  const n = w * h;
  const lvl = 1 + Math.max(SEG.whiteStepMin, SEG.whiteStepSigmas * sig);
  const { bright, comp, stack } = scratch;
  comp.fill(0);
  // Brighter than the table by the step, or faint print (weak or pale) at least as bright as the
  // table: a white piece's bluish-white parts are not much brighter, but they are not table.
  for (let p = 0; p < n; p++)
    bright[p] =
      !ignore[p] &&
      cls[p] !== STRONG &&
      cls[p] !== SHADOW &&
      (alpha[p]! > lvl || (SEG.whiteWithFaint && (cls[p] === WEAK || cls[p] === PALE) && alpha[p]! >= 1))
        ? 1
        : 0;
  let anyIgnore = false;
  for (let p = 0; p < n && !anyIgnore; p++) if (ignore[p]) anyIgnore = true;
  const minA = SEG.whiteMinArea * piecePx;
  const maxA = SEG.whiteMaxArea * piecePx;
  const rOut = SEG.whiteRingOutPx;
  const shineMax = SEG.shineMaxArea * piecePx;
  let id = 0;
  const pix: number[] = [];
  for (let s0 = 0; s0 < n; s0++) {
    if (!bright[s0] || comp[s0]) continue;
    id++;
    // Flood fill (8-connected); stop collecting once clearly bigger than a piece (the rest is still
    // labelled, and the area is skipped).
    let top = 0;
    stack[top++] = s0;
    comp[s0] = id;
    pix.length = 0;
    let cnt = 0;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    while (top) {
      const p = stack[--top]!;
      cnt++;
      if (cnt <= shineMax) pix.push(p);
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (bright[q] && !comp[q]) {
            comp[q] = id;
            stack[top++] = q;
          }
        }
      }
    }
    if (pix.length > maxA) {
      // Bigger than a piece: maybe a lamp's shine with pieces in or at it (SEG.shine).
      if (SEG.shine && cnt >= SEG.shineMinArea * piecePx && cnt <= shineMax)
        shineArea(pix, [x0, y0, x1, y1], cls, alpha, anyIgnore ? ignore : null, bright, w, h, piecePx, lvl, whiteOut);
      continue;
    }
    if (pix.length < minA) continue;
    const bx0 = Math.max(0, x0 - rOut);
    const by0 = Math.max(0, y0 - rOut);
    const bw = Math.min(w - 1, x1 + rOut) - bx0 + 1;
    const bh = Math.min(h - 1, y1 + rOut) - by0 + 1;
    const m = new Uint8Array(bw * bh);
    for (const p of pix) {
      const x = p % w;
      m[((p - x) / w - by0) * bw + x - bx0] = 1;
    }
    if (!whitePasses(m, bw, bh, bx0, by0, pix.length, cls, alpha, ignore, w)) continue;
    for (const p of pix) {
      if (cls[p] !== STRONG) cls[p] = WEAK;
      if (whiteOut) whiteOut[p] = 1;
    }
  }
}

/**
 * The white-step test on one area `m` (a 0/1 box image at bx0, by0, with `area` pixels): solid,
 * alone, ending in a sharp step (SEG.whiteStep). Optionally (`within`: another 0/1 box image of the
 * same size, the shine it sticks out of) the ring counts only pixels outside `within` and must be at
 * least `SEG.shinePartRing` of the whole ring, and the border band leaves out what touches `within`.
 */
function whitePasses(
  m: Uint8Array,
  bw: number,
  bh: number,
  bx0: number,
  by0: number,
  area: number,
  cls: Uint8Array,
  alpha: Float32Array,
  ignore: Uint8Array | null,
  w: number,
  within?: Uint8Array,
): boolean {
  // The area, its core (≥ 2 px inside its border) and the ring rIn..rOut px outside it, in its box.
  const coreM = boxMorph(m, bw, bh, -2);
  let core = 0;
  for (let q = 0; q < bw * bh; q++) core += coreM[q]!;
  // Solid, not a thin bright line or ring (a drawn outline, a reflection along an edge).
  if (core < SEG.whiteCore * area) return false;
  const near = boxMorph(m, bw, bh, SEG.whiteRingPx - 1);
  const far = boxMorph(m, bw, bh, SEG.whiteRingOutPx);
  const nearWithin = within ? boxMorph(within, bw, bh, 2) : null;
  const inner: number[] = [];
  const band: number[] = [];
  const ring: number[] = [];
  let ringAll = 0;
  let ringPrint = 0;
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      const q = by * bw + bx;
      const p = (by0 + by) * w + bx0 + bx;
      if (m[q]) {
        inner.push(alpha[p]!);
        if (!coreM[q] && !(nearWithin && nearWithin[q])) band.push(alpha[p]!);
      } else if (far[q] && !near[q]) {
        // Cut by the table's edge or a card: leave it to the usual cues.
        if (ignore && ignore[p]) return false;
        ringAll++;
        if (within && within[q]) continue;
        ring.push(alpha[p]!);
        if (cls[p] === STRONG) ringPrint++;
      }
    }
  if (ring.length < 8 || !band.length) return false;
  if (within && ring.length < SEG.shinePartRing * ringAll) return false;
  // A light patch of a printed piece (a white dress next to its dark print) has print around it; a
  // white piece lies alone, ringed by table and shadow.
  if (ringPrint > SEG.whiteRingPrint * ring.length) return false;
  const gain = median(inner) - 1;
  const outside = median(ring) - 1;
  // A sharp step: just outside, the brightness is down near the table's, and its own border band is
  // still near its middle's (a soft spot's border sits at the threshold, whatever its peak).
  return gain > 0 && outside <= SEG.whiteRingDrop * gain && median(band) - 1 - outside >= SEG.whiteEdgeDrop * gain;
}

/** A crop of a 0/1 box image (bw wide) to the sub-box x0, y0, cw × ch. */
function cropBox(src: Uint8Array, bw: number, x0: number, y0: number, cw: number, ch: number): Uint8Array {
  const out = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) out.set(src.subarray((y0 + y) * bw + x0, (y0 + y) * bw + x0 + cw), y * cw);
  return out;
}

/** 8-connected components of a 0/1 box image: each component's box positions. */
function boxComponents(m: Uint8Array, bw: number, bh: number): number[][] {
  const lab = new Uint8Array(bw * bh);
  const out: number[][] = [];
  const st: number[] = [];
  for (let q0 = 0; q0 < bw * bh; q0++) {
    if (!m[q0] || lab[q0]) continue;
    const part: number[] = [];
    st.length = 0;
    st.push(q0);
    lab[q0] = 1;
    while (st.length) {
      const q = st.pop()!;
      part.push(q);
      const x = q % bw;
      const y = (q - x) / bw;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
          const r = yy * bw + xx;
          if (m[r] && !lab[r]) {
            lab[r] = 1;
            st.push(r);
          }
        }
    }
    out.push(part);
  }
  return out;
}

/**
 * A lamp's shine on a coloured table (SEG.shine): a bright area much bigger than a piece whose body
 * (what a square wider than any piece fits in) is mostly faint print and fades softly into open
 * table. It becomes GLARE (table-like: pieces in it stand alone); what sticks out of the body gets
 * the white-step test on its own outer border (white pieces at the shine's rim).
 */
function shineArea(
  pix: number[],
  bbox: [number, number, number, number],
  cls: Uint8Array,
  alpha: Float32Array,
  ignore: Uint8Array | null,
  bright: Uint8Array,
  w: number,
  h: number,
  piecePx: number,
  lvl: number,
  whiteOut?: Uint8Array,
): void {
  // (`ignore` is null when the photo has none: no marker cards.)
  // Hardly any faint print: white-table glare, paper.
  let faint = 0;
  for (const p of pix) if (cls[p] === WEAK || cls[p] === PALE) faint++;
  if (faint < SEG.shineFaintS * pix.length) return;
  const pad = 8;
  const bx0 = Math.max(0, bbox[0] - pad);
  const by0 = Math.max(0, bbox[1] - pad);
  const bw = Math.min(w - 1, bbox[2] + pad) - bx0 + 1;
  const bh = Math.min(h - 1, bbox[3] + pad) - by0 + 1;
  // Box position → image position.
  const img = new Int32Array(bw * bh);
  for (let y = 0, q = 0; y < bh; y++) for (let x = 0; x < bw; x++, q++) img[q] = (by0 + y) * w + bx0 + x;
  const at = (q: number) => img[q]!;
  const S = new Uint8Array(bw * bh);
  for (const p of pix) {
    const x = p % w;
    S[((p - x) / w - by0) * bw + x - bx0] = 1;
  }
  // Touching a marker card (the only `ignore` at this stage; the table's own edge is not known yet).
  if (ignore) {
    const S1 = boxMorph(S, bw, bh, 1);
    for (let q = 0; q < bw * bh; q++) if (S1[q] && ignore[at(q)]) return;
  }
  // Body: closed by `shineClose` px (pieces and scratches inside a shine leave holes), opened by a
  // square wider than a piece's body.
  const R = Math.max(3, Math.round(SEG.shineOpen * Math.sqrt(piecePx)));
  const closed = boxMorph(boxMorph(S, bw, bh, SEG.shineClose), bw, bh, -SEG.shineClose);
  const B = boxMorph(boxMorph(closed, bw, bh, -R), bw, bh, R);
  let bodyN = 0;
  let bodyFaint = 0;
  const body: number[] = [];
  for (let q = 0; q < bw * bh; q++) {
    if (!B[q] || !S[q]) continue;
    const p = at(q);
    bodyN++;
    body.push(alpha[p]!);
    if (cls[p] === WEAK || cls[p] === PALE) bodyFaint++;
  }
  if (bodyN < SEG.shineBodyMin * piecePx) return;
  if (bodyFaint < SEG.shineFaint * bodyN) return;
  // Free border: the ring 2–4 px outside the (closed) area that is open table (not bright, not print
  // or shadow), and how much the area's border band next to it is brighter than it.
  const n2 = boxMorph(closed, bw, bh, 1);
  const n4 = boxMorph(closed, bw, bh, 4);
  const freeRing = new Uint8Array(bw * bh);
  const ringA: number[] = [];
  let ringN = 0;
  let freeN = 0;
  for (let q = 0; q < bw * bh; q++) {
    if (!n4[q] || n2[q]) continue;
    ringN++;
    const p = at(q);
    const c = cls[p];
    if (!bright[p] && !(ignore && ignore[p]) && (c === TABLE || c === PALE || c === GLARE)) {
      freeRing[q] = 1;
      freeN++;
      ringA.push(alpha[p]!);
    }
  }
  if (freeN < SEG.shineFree * ringN || freeN < SEG.shineFreeMin * Math.sqrt(piecePx)) return;
  const nearFree = boxMorph(freeRing, bw, bh, 4);
  const e2 = boxMorph(closed, bw, bh, -2);
  const bandA: number[] = [];
  for (let q = 0; q < bw * bh; q++) if (S[q] && !e2[q] && nearFree[q]) bandA.push(alpha[at(q)]!);
  if (!bandA.length) return;
  const gain = median(body) - 1;
  const step = median(bandA) - median(ringA);
  if (gain <= 0 || step >= SEG.shineSoft * gain) return;
  const rOut = SEG.whiteRingOutPx;
  // A sub-box around `part` (box positions) with the ring margin, for the white-step tests.
  const sub = (part: number[]) => {
    let x0 = bw;
    let y0 = bh;
    let x1 = 0;
    let y1 = 0;
    for (const q of part) {
      const x = q % bw;
      const y = (q - x) / bw;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    const sx = Math.max(0, x0 - rOut - 3);
    const sy = Math.max(0, y0 - rOut - 3);
    const sw = Math.min(bw - 1, x1 + rOut + 3) - sx + 1;
    const sh = Math.min(bh - 1, y1 + rOut + 3) - sy + 1;
    const m = new Uint8Array(sw * sh);
    for (const q of part) {
      const x = q % bw;
      m[((q - x) / bw - sy) * sw + x - sx] = 1;
    }
    return { m, sx, sy, sw, sh };
  };
  // Parts sticking out of the body: white pieces at the shine's rim keep the white-step test.
  const keep = new Uint8Array(bw * bh);
  if (SEG.shineParts) {
    const rest = new Uint8Array(bw * bh);
    for (let q = 0; q < bw * bh; q++) rest[q] = S[q] && !B[q] ? 1 : 0;
    for (const part of boxComponents(rest, bw, bh)) {
      if (part.length < SEG.whiteMinArea * piecePx || part.length > SEG.whiteMaxArea * piecePx) continue;
      const { m, sx, sy, sw, sh } = sub(part);
      if (whitePasses(m, sw, sh, bx0 + sx, by0 + sy, part.length, cls, alpha, ignore, w, cropBox(B, bw, sx, sy, sw, sh))) for (const q of part) keep[q] = 1;
    }
  }
  // Holes the shine encloses (not reached from the box's border without crossing it).
  const outside = new Uint8Array(bw * bh);
  const st: number[] = [];
  const reach = (r: number) => {
    if (!S[r] && !outside[r]) {
      outside[r] = 1;
      st.push(r);
    }
  };
  for (let x = 0; x < bw; x++) {
    reach(x);
    reach((bh - 1) * bw + x);
  }
  for (let y = 0; y < bh; y++) {
    reach(y * bw);
    reach(y * bw + bw - 1);
  }
  while (st.length) {
    const q = st.pop()!;
    const x = q % bw;
    if (x > 0) reach(q - 1);
    if (x < bw - 1) reach(q + 1);
    if (q >= bw) reach(q - bw);
    if (q < (bh - 1) * bw) reach(q + bw);
  }
  // The hot middle of a reflection can be far off the table's colour (classed strong print): bright
  // "strong print" in the shine's holes is shine too (IMG_9263). Dark pieces in it are not bright.
  // A pastel piece lying in the middle of the shine is lost with it: neither its edge (the hot
  // middle's is about as sharp) nor its contact shadow (too faint in the shine) told them apart
  // (review 2026-11-17); it was lost before too, inside the "object".
  for (let q = 0; q < bw * bh; q++) {
    if (S[q] || outside[q]) continue;
    const p = at(q);
    if (cls[p] === STRONG && alpha[p]! > lvl) {
      cls[p] = GLARE;
      if (whiteOut) whiteOut[p] = 2;
    }
  }
  for (let q = 0; q < bw * bh; q++) {
    if (!S[q]) continue;
    const p = at(q);
    if (keep[q]) {
      if (cls[p] !== STRONG) cls[p] = WEAK;
      if (whiteOut) whiteOut[p] = 1;
    } else {
      cls[p] = GLARE;
      if (whiteOut) whiteOut[p] = 2;
    }
  }
}

/**
 * Shadow-like pixels that a cast shadow can't explain are print (pale-grey / blue-grey print is
 * "the table's colour, only darker", exactly like a shadow).
 *
 * 1. The light direction: around strong print, which side has shadow-like pixels, and how far
 *    (side-light shadows are 1–3 mm long and point away from the light; the contact shadow and
 *    halo are a thin ring on every side).
 * 2. Along lines in that direction, each run of shadow-like pixels is compared with what a shadow
 *    could be: running from print to table it can be at most the shadow length (+ penumbra), and
 *    from table to print at most the halo. (Print to print is left alone: a blank's hollow is
 *    shadowed from three sides.)
 *    The part of a run beyond that — on the print side — is print and becomes PALE.
 */
function explainShadows(
  cls: Uint8Array,
  w: number,
  h: number,
  sppm: number,
  ignore: Uint8Array,
): { dir: Vec2; lengthMm: number; haloMm: number; explained: Uint8Array } | null {
  const isFg = (k: number) => k === STRONG || k === WEAK;
  // 1. Direction and length.
  const samples: number[] = [];
  const normals: number[] = [];
  for (let y = 1; y < h - 1; y += 2)
    for (let x = 1; x < w - 1; x += 1) {
      const p = y * w + x;
      if (cls[p] !== STRONG) continue;
      if (isFg(cls[p - 1]!) && isFg(cls[p + 1]!) && isFg(cls[p - w]!) && isFg(cls[p + w]!)) continue;
      // Outward normal of the print edge (away from the print pixels around).
      let nx = 0;
      let ny = 0;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue;
          if (isFg(cls[yy * w + xx]!)) {
            nx -= dx;
            ny -= dy;
          }
        }
      const nl = Math.hypot(nx, ny);
      if (nl < 2) continue;
      samples.push(p);
      normals.push(nx / nl, ny / nl);
    }
  if (samples.length < 200) return null;
  const step = Math.max(1, Math.floor(samples.length / 6000));
  const Ls: number[] = [];
  for (let mm = 0.3; mm <= 4.5; mm += 0.5) Ls.push(mm);
  const expect = (theta: number): number => {
    const c = Math.cos(theta);
    const sn = Math.sin(theta);
    let len = 0;
    for (const mm of Ls) {
      const dx = Math.round(c * mm * sppm);
      const dy = Math.round(sn * mm * sppm);
      let sh = 0;
      let tot = 0;
      for (let i = 0; i < samples.length; i += step) {
        // Only edges facing this way (their own shadow side), not into the piece.
        if (normals[2 * i]! * c + normals[2 * i + 1]! * sn < 0.7) continue;
        const p = samples[i]!;
        const x = (p % w) + dx;
        const y = Math.floor(p / w) + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const k = cls[y * w + x]!;
        if (isFg(k) || ignore[y * w + x]) continue;
        tot++;
        if (k === SHADOW) sh++;
      }
      if (tot) len += (sh / tot) * 0.5;
    }
    return len;
  };
  let best = 0;
  let bestL = -1;
  const n = 24;
  const lens: number[] = [];
  for (let i = 0; i < n; i++) {
    const L = expect((i / n) * 2 * Math.PI);
    lens.push(L);
    if (L > bestL) {
      bestL = L;
      best = i;
    }
  }
  const theta = (best / n) * 2 * Math.PI;
  const halo = Math.min(...lens);
  const lengthMm = bestL;
  const dir: Vec2 = [Math.cos(theta), Math.sin(theta)];
  const maxShadow = (lengthMm + SEG.shadowPenumbraMm) * sppm;
  const maxHalo = (halo + SEG.haloSlackMm) * sppm;

  // 2. Runs along lines parallel to dir (DDA: one pixel per step on the major axis).
  const major = Math.abs(dir[0]) >= Math.abs(dir[1]) ? 0 : 1;
  const sMaj = Math.sign(dir[major]!) || 1;
  const slope = dir[1 - major]! / Math.abs(dir[major]!);
  const stepLen = Math.hypot(1, slope);
  const nMaj = major === 0 ? w : h;
  const nMin = major === 0 ? h : w;
  const span = Math.ceil(Math.abs(slope) * nMaj) + 1;
  const toPale: number[] = [];
  const explained = new Uint8Array(w * h);
  // One line's pixel indexes, reused for every line (a number[] grown by push was ~⅓ of this
  // step, review 2026-11-10).
  const line = new Int32Array(nMaj);
  const kind = (q: number) => (q < 0 || ignore[q] ? TABLE : cls[q] === GLARE ? TABLE : cls[q]!);
  // Minor-axis position of step t; monotonic in t, so a line's on-image steps are one run of t.
  const onImage = (m0: number, t: number) => {
    const b = Math.round(m0 + slope * t);
    return b >= 0 && b < nMin;
  };
  for (let m0 = -span; m0 < nMin + span; m0++) {
    // The run's ends by bisection, instead of stepping through the off-image part of the line (up
    // to ¾ of all steps when the light comes diagonally). Past the run's end nothing more is on
    // the image, which reads the same as the line's end.
    let t0 = 0;
    let t1 = nMaj;
    if (!onImage(m0, 0)) {
      // The run starts after t = 0: find where b crosses into [0, nMin) (if it does at all).
      const below = Math.round(m0) < 0;
      let lo = 0;
      let hi = nMaj;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        const b = Math.round(m0 + slope * mid);
        if (below ? b < 0 : b >= nMin) lo = mid;
        else hi = mid;
      }
      if (hi >= nMaj || !onImage(m0, hi)) continue;
      t0 = hi;
    }
    if (!onImage(m0, nMaj - 1)) {
      let lo = t0;
      let hi = nMaj - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (onImage(m0, mid)) lo = mid;
        else hi = mid;
      }
      t1 = lo + 1;
    }
    let ln = 0;
    for (let t = t0; t < t1; t++) {
      const a = sMaj > 0 ? t : nMaj - 1 - t;
      const b = Math.round(m0 + slope * t);
      line[ln++] = major === 0 ? b * w + a : a * w + b;
    }
    // Scan runs of SHADOW along the line.
    let i = 0;
    while (i < ln) {
      if (kind(line[i]!) !== SHADOW) {
        i++;
        continue;
      }
      let j = i;
      while (j < ln && kind(line[j]!) === SHADOW) j++;
      const before = i > 0 ? kind(line[i - 1]!) : TABLE;
      const after = j < ln ? kind(line[j]!) : TABLE;
      const L = (j - i) * stepLen;
      const fgB = isFg(before) || before === PALE;
      const fgA = isFg(after) || after === PALE;
      if (fgB && !fgA) {
        // print → shadow → table: the part beyond the shadow length, next to the print, is print.
        const extra = Math.floor((L - maxShadow) / stepLen);
        for (let k = 0; k < extra; k++) toPale.push(line[i + k]!);
        for (let k = Math.max(0, extra); k < j - i; k++) explained[line[i + k]!] = 1;
      } else if (!fgB && fgA && SEG.haloRule) {
        const extra = Math.floor((L - maxHalo) / stepLen);
        for (let k = 0; k < extra; k++) toPale.push(line[j - 1 - k]!);
      } else if (fgB && fgA) {
        // Between print and print: a shadowed blank (the hollow of a piece) or a pale band in the
        // print look alike here; left to the ring / fragment logic. Short runs are shadow
        // (a gap between pieces, a blank in shade) and must not be taken as grey print.
        if (L <= maxShadow * SEG.gapShadowFactor) for (let k = i; k < j; k++) explained[line[k]!] = 1;
      } else if (SEG.islandRule && L <= SEG.islandMaxMm * sppm) {
        // table → shadow → table: a pale-grey piece and its own shadow. The middle is print.
        const a0 = Math.ceil(maxHalo / stepLen);
        const a1 = j - i - Math.ceil(maxShadow / stepLen);
        for (let k = a0; k < a1; k++) toPale.push(line[i + k]!);
      }
      i = j;
    }
  }
  for (const q of toPale) cls[q] = PALE;
  return { dir, lengthMm, haloMm: halo, explained };
}

/** 1 where a pixel of class `k` lies within a (2r+1)² box (separable running max). */
function dilateBox(cls: Uint8Array, k: number, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let last = -Infinity;
    for (let x = 0; x < w; x++) {
      if (cls[y * w + x] === k) last = x;
      if (x - last <= r) tmp[y * w + x] = 1;
    }
    last = Infinity;
    for (let x = w - 1; x >= 0; x--) {
      if (cls[y * w + x] === k) last = x;
      if (last - x <= r) tmp[y * w + x] = 1;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -Infinity;
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) last = y;
      if (y - last <= r) out[y * w + x] = 1;
    }
    last = Infinity;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) last = y;
      if (last - y <= r) out[y * w + x] = 1;
    }
  }
  return out;
}

/**
 * The table: the largest connected table-like area (table, shadow, pale, glare classes) plus
 * everything it encloses (pieces, assembled areas, objects lying on it). Null when no area
 * covers at least `tableMinShare` of the photo (then the whole photo is searched). `bright`: nearly
 * as bright as the table (alpha over `tableMinAlpha`).
 */
function tableRegion(cv: Cv, cls: Uint8Array, bright: (p: number) => boolean, w: number, h: number, sppm: number): Uint8Array | null {
  return withScope((sc) => {
    // Coarse grid (~2 mm cells): a cell is table when ≥ 30 % of it looks like table.
    const B = Math.max(1, Math.round(2 * sppm));
    const cw = Math.ceil(w / B);
    const ch = Math.ceil(h / B);
    const cnt = new Uint16Array(cw * ch);
    const tot = new Uint16Array(cw * ch);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const g = Math.floor(y / B) * cw + Math.floor(x / B);
        tot[g]!++;
        const k = cls[p];
        // Table-coloured and nearly as bright (piece shadows are enclosed anyway; a grey rug or
        // the floor beyond the table edge is darker).
        if (k === TABLE || k === PALE || k === GLARE || (k === SHADOW && bright(p))) cnt[g]!++;
      }
    const t = new Uint8Array(cw * ch);
    for (let g = 0; g < cw * ch; g++) t[g] = cnt[g]! >= 0.3 * tot[g]! ? 255 : 0;
    // Close across pieces lying on the table (≤ ~30 mm), so the gaps between pieces stay one table.
    const m = toMat(cv, sc, t, cw, ch);
    const r = Math.max(1, Math.round(SEG.tableCloseMm / 2));
    const k = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
    cv.morphologyEx(m, m, cv.MORPH_CLOSE, k, new cv.Point(-1, -1), 1, cv.BORDER_REPLICATE);
    const l = sc.keep(new cv.Mat());
    const st = sc.keep(new cv.Mat());
    const ce = sc.keep(new cv.Mat());
    const n: number = cv.connectedComponentsWithStats(m, l, st, ce, 4, cv.CV_32S);
    const s: Int32Array = st.data32S.slice();
    let best = 0;
    for (let i = 1; i < n; i++) if (!best || s[i * 5 + 4]! > s[best * 5 + 4]!) best = i;
    if (!best || s[best * 5 + 4]! < SEG.tableMinShare * cw * ch) return null;
    const lab: Int32Array = l.data32S.slice();
    const only = new Uint8Array(cw * ch);
    for (let g = 0; g < cw * ch; g++) only[g] = lab[g] === best ? 255 : 0;
    // A table top is convex (a rectangle seen in perspective, cut by the photo's edges): everything
    // inside its outline's convex hull lies on it. Filling only enclosed holes missed a finished
    // puzzle reaching to the photo's edge, where the table no longer surrounds it (owner's
    // IMG_9272, 2026-11-08: ~30 % of the puzzle taken as off the table).
    const onlyMat = toMat(cv, sc, only, cw, ch);
    const cts = sc.keep(new cv.MatVector());
    const hier = sc.keep(new cv.Mat());
    cv.findContours(onlyMat, cts, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let big = -1;
    let bigA = 0;
    for (let i = 0; i < cts.size(); i++) {
      const a = cv.contourArea(sc.keep(cts.get(i)));
      if (a > bigA) [big, bigA] = [i, a];
    }
    const filled = fillHoles(cv, sc, onlyMat);
    if (SEG.tableConvex && big >= 0) {
      // Non-table areas inside the hull that the table borders far more than their open sides (the
      // photo's edge or the hull's chord) join the table: a puzzle reaching the photo's edge. Bays
      // in the table's outline (floor past its edge, clutter around a tray) are open along the
      // chord and stay off.
      const hullM = sc.keep(cv.Mat.zeros(ch, cw, cv.CV_8UC1));
      const hull = sc.keep(new cv.Mat());
      cv.convexHull(sc.keep(cts.get(big)), hull, false, true);
      const hv = sc.keep(new cv.MatVector());
      hv.push_back(hull);
      cv.fillPoly(hullM, hv, new cv.Scalar(255));
      const fd: Uint8Array = filled.data;
      const hd: Uint8Array = hullM.data;
      const cand = new Uint8Array(cw * ch);
      for (let g = 0; g < cw * ch; g++) cand[g] = hd[g] && !fd[g] ? 255 : 0;
      const cl = sc.keep(new cv.Mat());
      const cs = sc.keep(new cv.Mat());
      const cc = sc.keep(new cv.Mat());
      const nc: number = cv.connectedComponentsWithStats(toMat(cv, sc, cand, cw, ch), cl, cs, cc, 4, cv.CV_32S);
      const lab2: Int32Array = cl.data32S;
      const edge = new Float64Array(nc);
      const tab = new Float64Array(nc);
      for (let y = 0; y < ch; y++)
        for (let x = 0; x < cw; x++) {
          const i = lab2[y * cw + x]!;
          if (!i) continue;
          // Open sides: the photo's edge, or the hull's own chord (a bay in the table's outline).
          if (
            x === 0 ||
            y === 0 ||
            x === cw - 1 ||
            y === ch - 1 ||
            !hd[y * cw + x - 1] ||
            !hd[y * cw + x + 1] ||
            !hd[(y - 1) * cw + x] ||
            !hd[(y + 1) * cw + x]
          )
            edge[i]!++;
          if ((x > 0 && fd[y * cw + x - 1]) || (x < cw - 1 && fd[y * cw + x + 1]) || (y > 0 && fd[(y - 1) * cw + x]) || (y < ch - 1 && fd[(y + 1) * cw + x]))
            tab[i]!++;
        }
      const join = new Uint8Array(nc);
      for (let i = 1; i < nc; i++) join[i] = tab[i]! > 0 && edge[i]! <= SEG.tableEdgeShare * tab[i]! ? 1 : 0;
      for (let g = 0; g < cw * ch; g++) if (join[lab2[g]!]) fd[g] = 255;
    }
    const f: Uint8Array = filled.data.slice();
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = f[Math.floor(y / B) * cw + Math.floor(x / B)]!;
    return out;
  });
}

// ---- Masks ----------------------------------------------------------------------------------------

function toMat(cv: Cv, sc: CvScope, data: Uint8Array, w: number, h: number): Mat {
  const m = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
  m.data.set(data);
  return m;
}

/** Fills holes: everything inside an outer contour becomes 255. */
function fillHoles(cv: Cv, sc: CvScope, src: Mat): Mat {
  const contours = sc.keep(new cv.MatVector());
  const hier = sc.keep(new cv.Mat());
  cv.findContours(src, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
  const dst = sc.keep(cv.Mat.zeros(src.rows, src.cols, cv.CV_8UC1));
  cv.drawContours(dst, contours, -1, new cv.Scalar(255), -1, cv.LINE_8);
  return dst;
}

/**
 * Fills only holes no bigger than `maxArea` px: the table seen through a gap in an assembled area
 * (or inside a ring of loose pieces) is table, not piece.
 */
function fillHolesMax(cv: Cv, sc: CvScope, src: Mat, maxArea: number): Mat {
  const inv = sc.keep(new cv.Mat());
  cv.bitwise_not(src, inv);
  const l = sc.keep(new cv.Mat());
  const st = sc.keep(new cv.Mat());
  const ce = sc.keep(new cv.Mat());
  const n: number = cv.connectedComponentsWithStats(inv, l, st, ce, 4, cv.CV_32S);
  const s: Int32Array = st.data32S.slice();
  const lab: Int32Array = l.data32S.slice();
  const w = src.cols;
  const h = src.rows;
  const fill = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const x = s[i * 5]!;
    const y = s[i * 5 + 1]!;
    const touches = x === 0 || y === 0 || x + s[i * 5 + 2]! >= w || y + s[i * 5 + 3]! >= h;
    fill[i] = !touches && s[i * 5 + 4]! <= maxArea ? 1 : 0;
  }
  const out = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
  const d: Uint8Array = src.data.slice();
  for (let p = 0; p < w * h; p++) if (fill[lab[p]!]) d[p] = 255;
  out.data.set(d);
  return out;
}

/**
 * Piece mask on the small image. Each step runs in its own scope so the big label / distance
 * images are freed before the next step allocates (keeps the WebAssembly heap small).
 */
function buildMask(
  cv: Cv,
  cls: Uint8Array,
  cardZone: Uint8Array,
  w: number,
  h: number,
  priorPx: number,
  sppm: number,
  explained: Uint8Array | null,
  grainy = false,
  marks: Uint8Array | null = null,
): Uint8Array {
  const n = w * h;
  // Pale print never covers more than a piece: bigger "pale" areas are the field being off
  // (over-exposure, a reflection), not pieces.
  withScope((sc) => {
    const pm = new Uint8Array(n);
    for (let p = 0; p < n; p++) pm[p] = cls[p] === PALE ? 255 : 0;
    const pmMat = toMat(cv, sc, pm, w, h);
    const pl = sc.keep(new cv.Mat());
    const pst = sc.keep(new cv.Mat());
    const pce = sc.keep(new cv.Mat());
    const np: number = cv.connectedComponentsWithStats(pmMat, pl, pst, pce, 8, cv.CV_32S);
    const ps: Int32Array = pst.data32S.slice();
    const plab: Int32Array = pl.data32S.slice();
    const big = new Uint8Array(np);
    for (let i = 1; i < np; i++) big[i] = ps[i * 5 + 4]! > SEG.paleMaxArea * priorPx ? 1 : 0;
    for (let p = 0; p < n; p++) if (big[plab[p]!]) cls[p] = TABLE;
  });
  // Hysteresis: weak/strong components that contain a strong pixel.
  const fg = new Uint8Array(n);
  for (let p = 0; p < n; p++) if (cls[p] === WEAK || cls[p] === STRONG || cls[p] === PALE) fg[p] = 255;
  withScope((sc) => {
    const fgMat = toMat(cv, sc, fg, w, h);
    const labels = sc.keep(new cv.Mat());
    const nl: number = cv.connectedComponents(fgMat, labels, 8, cv.CV_32S);
    const lab: Int32Array = labels.data32S.slice();
    const hasStrong = new Uint8Array(nl);
    const size = new Float64Array(nl);
    for (let p = 0; p < n; p++) {
      if (cls[p] === STRONG) hasStrong[lab[p]!] = 1;
      size[lab[p]!]!++;
    }
    for (let i = 1; i < nl; i++) if (size[i]! >= SEG.weakBlob * priorPx) hasStrong[i] = 1;
    for (let p = 0; p < n; p++) fg[p] = lab[p]! > 0 && hasStrong[lab[p]!] ? 255 : 0;
  });

  // Grey print: pale-grey/blue-grey print is "the table's colour, only darker", like a shadow. But
  // cast shadows are thin bands (≤ ~3.5 mm) next to pieces; shadow-like pixels far from both the
  // table and any coloured print are print. Their region is grown back over shadow-like pixels
  // by the same distance (the refinement later puts the edge between print and shadow).
  if (SEG.greyCoreMm > 0)
    withScope((sc) => {
      const notTable = new Uint8Array(n);
      for (let p = 0; p < n; p++) notTable[p] = cls[p] === TABLE || cls[p] === GLARE ? 0 : 255;
      const ntMat = toMat(cv, sc, notTable, w, h);
      const dT = sc.keep(new cv.Mat());
      cv.distanceTransform(ntMat, dT, cv.DIST_L2, 3);
      const notFg = new Uint8Array(n);
      for (let p = 0; p < n; p++) notFg[p] = fg[p] ? 0 : 255;
      const nfMat = toMat(cv, sc, notFg, w, h);
      const dF = sc.keep(new cv.Mat());
      cv.distanceTransform(nfMat, dF, cv.DIST_L2, 3);
      const dt: Float32Array = dT.data32F.slice();
      const df: Float32Array = dF.data32F.slice();
      const tCore = (grainy ? SEG.greyCoreGrainyMm : SEG.greyCoreMm) * sppm;
      const fCore = SEG.greyFgMm * sppm;
      const grow = new Uint8Array(n);
      let any = false;
      for (let p = 0; p < n; p++) {
        if (cls[p] !== SHADOW && cls[p] !== PALE) continue;
        grow[p] = 255; // where the core may grow
        if (cls[p] === SHADOW && dt[p]! > tCore && df[p]! > fCore && (grainy || !(explained && explained[p]))) {
          notTable[p] = 254; // core marker (reuses the buffer)
          any = true;
        }
      }
      if (any) {
        const core = new Uint8Array(n);
        for (let p = 0; p < n; p++) core[p] = notTable[p] === 254 ? 255 : 0;
        const coreMat = toMat(cv, sc, core, w, h);
        const growMat = toMat(cv, sc, grow, w, h);
        const k3 = sc.keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
        const steps = Math.ceil(tCore);
        for (let i = 0; i < steps; i++) {
          cv.dilate(coreMat, coreMat, k3);
          cv.bitwise_and(coreMat, growMat, coreMat);
        }
        // Grey print of loose pieces comes in piece-sized patches; a large patch is the soft shadow
        // of a person or the phone, not print.
        const gl = sc.keep(new cv.Mat());
        const gs = sc.keep(new cv.Mat());
        const gc = sc.keep(new cv.Mat());
        const ng: number = cv.connectedComponentsWithStats(coreMat, gl, gs, gc, 8, cv.CV_32S);
        const gst: Int32Array = gs.data32S.slice();
        const glab: Int32Array = gl.data32S.slice();
        const ok = new Uint8Array(ng);
        for (let i = 1; i < ng; i++) ok[i] = gst[i * 5 + 4]! <= SEG.greyMaxArea * priorPx ? 1 : 0;
        for (let p = 0; p < n; p++) {
          if (!ok[glab[p]!]) continue;
          fg[p] = 255;
          // On a grainy box lid or tray, pieces printed in the surface's own colour are only darker
          // (brown on brown): a piece-sized darker patch is clear evidence there, so it counts as
          // strong print (the white table keeps the cautious reading).
          if (grainy && cls[p] === SHADOW) cls[p] = STRONG;
        }
      }
    });

  // Pale pieces: holes of (piece ∪ shadow-like ring).
  const cand = withScope((sc) => {
    const ring = new Uint8Array(n);
    for (let p = 0; p < n; p++) ring[p] = fg[p] || cls[p] === SHADOW ? 255 : 0;
    const ringMat = toMat(cv, sc, ring, w, h);
    // Close small breaks in the ring (the lit side of a piece has only a faint contact shadow).
    const kr = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(SEG.ringClose, SEG.ringClose)));
    cv.morphologyEx(ringMat, ringMat, cv.MORPH_CLOSE, kr);
    const ringC: Uint8Array = ringMat.data.slice();
    for (let p = 0; p < n; p++) ring[p] = ringC[p]!;
    const ringFilled = fillHoles(cv, sc, ringMat);
    const rf: Uint8Array = ringFilled.data.slice();
    const inner = new Uint8Array(n);
    // Shine (marks 2, SEG.shine) is table: speckle inside it never encloses a pale piece.
    for (let p = 0; p < n; p++) inner[p] = rf[p] && !ring[p] && !cardZone[p] && !(marks && marks[p] === 2) ? 255 : 0;
    const innerMat = toMat(cv, sc, inner, w, h);
    const il = sc.keep(new cv.Mat());
    const stats = sc.keep(new cv.Mat());
    const cents = sc.keep(new cv.Mat());
    const ni: number = cv.connectedComponentsWithStats(innerMat, il, stats, cents, 8, cv.CV_32S);
    const st: Int32Array = stats.data32S.slice();
    const ild: Int32Array = il.data32S.slice();
    // Which interiors are pale print, and which are just table enclosed by pieces and shadows (a
    // dense layout makes many)? Print: a fair share of it is pale (a little brighter or off-colour),
    // or it borders at most one piece and is piece-shaped. A table island borders several pieces.
    const fgl = sc.keep(new cv.Mat());
    const fgst = sc.keep(new cv.Mat());
    const fgce = sc.keep(new cv.Mat());
    cv.connectedComponentsWithStats(toMat(cv, sc, fg, w, h), fgl, fgst, fgce, 8, cv.CV_32S);
    const fgLab: Int32Array = fgl.data32S.slice();
    const fgArea: Int32Array = fgst.data32S.slice();
    const paleN = new Float64Array(ni);
    const touch: Array<Set<number>> = Array.from({ length: ni }, () => new Set<number>());
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const i = ild[p]!;
        if (!i) continue;
        if (cls[p] === PALE) paleN[i]!++;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const l = fgLab[yy * w + xx]!;
            if (l) touch[i]!.add(l);
          }
        }
      }
    const keep = new Uint8Array(ni);
    for (let i = 1; i < ni; i++) {
      const a = st[i * 5 + 4]!;

      if (a > SEG.maxInterior * priorPx) continue;
      const paleShare = paleN[i]! / a;
      // Small holes are filled later anyway when a piece surrounds them.
      // Bordering several bits of print that together with it make one piece: a pale band
      // between them (a piece whose print is partly near-white), not a gap between pieces. (One
      // bit only would also take in the shadowed hollow of a blank.)
      let union = a;
      for (const l of touch[i]!) union += fgArea[l * 5 + 4]!;
      if (
        paleShare >= SEG.interiorPale ||
        (touch[i]!.size <= 1 && a >= SEG.interiorMin * priorPx) ||
        (touch[i]!.size >= 2 && union <= SEG.fragmentUnion * priorPx)
      )
        keep[i] = 1;
    }
    const cand = new Uint8Array(n);
    for (let p = 0; p < n; p++) cand[p] = (fg[p] || keep[ild[p]!]) && !cardZone[p] ? 255 : 0;
    return cand;
  });

  // Morphology: close small gaps, fill holes, open away thin bridges / specks.
  return withScope((sc) => {
    const candMat = toMat(cv, sc, cand, w, h);
    const k3 = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3)));
    const closed = sc.keep(new cv.Mat());
    cv.morphologyEx(candMat, closed, cv.MORPH_CLOSE, k3);
    const filled = fillHolesMax(cv, sc, closed, SEG.maxHole * priorPx);
    const opened = sc.keep(new cv.Mat());
    cv.morphologyEx(filled, opened, cv.MORPH_OPEN, k3);
    return new Uint8Array(opened.data);
  });
}

/** Glare regions: bright colourless pixels on the TABLE (not inside a piece: white print is not glare), broad spots only. */
function glareMask(cv: Cv, sc: CvScope, cls: Uint8Array, pieceMask: Uint8Array, w: number, h: number, sppm: number): Uint8Array {
  const n = w * h;
  const g = new Uint8Array(n);
  for (let p = 0; p < n; p++) g[p] = cls[p] === GLARE && !pieceMask[p] ? 255 : 0;
  const m = toMat(cv, sc, g, w, h);
  // A lamp's reflection is a broad spot; specks and slivers (white print at a piece's edge) are not.
  const kr = Math.max(1, Math.round(SEG.glareOpenMm * sppm));
  const k = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * kr + 1, 2 * kr + 1)));
  const o = sc.keep(new cv.Mat());
  cv.morphologyEx(m, o, cv.MORPH_OPEN, k);
  const labels = sc.keep(new cv.Mat());
  const stats = sc.keep(new cv.Mat());
  const cents = sc.keep(new cv.Mat());
  const nl: number = cv.connectedComponentsWithStats(o, labels, stats, cents, 8, cv.CV_32S);
  const st: Int32Array = stats.data32S.slice();
  const minA = SEG.glareMinMm2 * sppm * sppm;
  const keep = new Uint8Array(nl);
  for (let i = 1; i < nl; i++) keep[i] = st[i * 5 + 4]! >= minA ? 1 : 0;
  const lab: Int32Array = labels.data32S.slice();
  const out = new Uint8Array(n);
  for (let p = 0; p < n; p++) out[p] = keep[lab[p]!] ? 1 : 0;
  return out;
}

// ---- Blobs → pieces ---------------------------------------------------------------------------------

interface BlobCtx {
  /** Time spent per sub-step (ms), reported in FindResult.timings as "pieces.*". */
  prof: { outline: number; colour: number; flags: number; [step: string]: number };
  rgba: PixelBuffer;
  img: SmallRgb;
  field: LightField;
  cls: Uint8Array;
  /** 1: white print found by its sharp step (SEG.whiteStep); 2: a lamp's shine (SEG.shine). */
  white: Uint8Array;
  pieceMask: Uint8Array;
  cardZone: Uint8Array;
  /** Printed marker cards lie on the table. */
  cards: boolean;
  glare: Uint8Array;
  geo: Geometry;
  factor: number;
  sppm: number;
  prior: number;
  puzzle?: KnownPuzzle;
  W: number;
  H: number;
}

/**
 * Loose pieces touching an assembled area or an object (blobs > `regionArea` × a piece) are cut
 * off: an opening with a disc of ~¼ piece side separates them (interlocked pieces stay joined
 * along whole edges), piece-sized parts (0.3–1.8 × expected) get labels of their own, and every
 * other pixel of the blob goes to its nearest part (breadth-first), so the assembled area keeps
 * its outline.
 */
function peelRegions(
  cv: Cv,
  cc: { nl: number; st: Int32Array; lab: Int32Array },
  w: number,
  h: number,
  expAt: (x: number, y: number) => number,
): { nl: number; st: Int32Array; lab: Int32Array } {
  const lab = cc.lab;
  const st: number[] = Array.from(cc.st);
  let nl = cc.nl;
  for (let i = 1; i < cc.nl; i++) {
    const x0 = st[i * 5]!;
    const y0 = st[i * 5 + 1]!;
    const bw = st[i * 5 + 2]!;
    const bh = st[i * 5 + 3]!;
    const expPx = expAt(x0 + bw / 2, y0 + bh / 2);
    if (st[i * 5 + 4]! <= SEG.regionArea * expPx) continue;
    const r = Math.max(1, Math.round(SEG.peelRadius * Math.sqrt(expPx)));
    const roi = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (lab[(y0 + y) * w + x0 + x] === i) roi[y * bw + x] = 255;
    const parts = withScope((sc) => {
      const m = toMat(cv, sc, roi, bw, bh);
      const k = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
      const o = sc.keep(new cv.Mat());
      cv.morphologyEx(m, o, cv.MORPH_OPEN, k);
      const l = sc.keep(new cv.Mat());
      const pst = sc.keep(new cv.Mat());
      const pce = sc.keep(new cv.Mat());
      const n: number = cv.connectedComponentsWithStats(o, l, pst, pce, 4, cv.CV_32S);
      return { n, lab: l.data32S.slice() as Int32Array, st: pst.data32S.slice() as Int32Array };
    });
    // Seeds: every opened part; piece-sized ones become pieces.
    const isPiece = new Uint8Array(parts.n);
    let pieceParts = 0;
    for (let j = 1; j < parts.n; j++) {
      const a = parts.st[j * 5 + 4]!;
      // Opening shrinks a piece a little (knob tips): compare with a slightly lower range.
      if (a >= SEG.peelPartMin * expPx && a <= SEG.peelPartMax * expPx) {
        isPiece[j] = 1;
        pieceParts++;
      }
    }
    if (!pieceParts) continue;
    // Typed queue and unrolled neighbours, typed boxes instead of a Map: an assembled area is
    // millions of small px, and the array literals per pixel took half of this step (review
    // 2026-11-10).
    const owner = new Int32Array(bw * bh).fill(-1);
    const queue = new Int32Array(bw * bh);
    let qn = 0;
    for (let q = 0; q < bw * bh; q++) {
      const j = parts.lab[q]!;
      if (j > 0) {
        owner[q] = j;
        queue[qn++] = q;
      }
    }
    for (let qi = 0; qi < qn; qi++) {
      const q = queue[qi]!;
      const x = q % bw;
      const y = (q - x) / bw;
      const o = owner[q]!;
      // Same neighbour order as before (right, left, down, up): it decides which part a pixel joins.
      if (x + 1 < bw && roi[q + 1] && owner[q + 1]! < 0) {
        owner[q + 1] = o;
        queue[qn++] = q + 1;
      }
      if (x > 0 && roi[q - 1] && owner[q - 1]! < 0) {
        owner[q - 1] = o;
        queue[qn++] = q - 1;
      }
      if (y + 1 < bh && roi[q + bw] && owner[q + bw]! < 0) {
        owner[q + bw] = o;
        queue[qn++] = q + bw;
      }
      if (y > 0 && roi[q - bw] && owner[q - bw]! < 0) {
        owner[q - bw] = o;
        queue[qn++] = q - bw;
      }
    }
    const nl0 = nl;
    const newId = new Int32Array(parts.n);
    for (let j = 1; j < parts.n; j++) if (isPiece[j]) newId[j] = nl++;
    // Box slot 0 is what stays region i; slot s ≥ 1 is new label nl0 + s − 1.
    const K = nl - nl0 + 1;
    const bx0 = new Int32Array(K).fill(0x7fffffff);
    const by0 = new Int32Array(K).fill(0x7fffffff);
    const bx1 = new Int32Array(K).fill(-1);
    const by1 = new Int32Array(K).fill(-1);
    const bn = new Int32Array(K);
    for (let yy = 0, q = 0; yy < bh; yy++)
      for (let xx = 0; xx < bw; xx++, q++) {
        if (!roi[q]) continue;
        const o = owner[q]!;
        const id = o > 0 && isPiece[o] ? newId[o]! : i;
        const s = id === i ? 0 : id - nl0 + 1;
        const x = x0 + xx;
        const y = y0 + yy;
        lab[y * w + x] = id;
        if (x < bx0[s]!) bx0[s] = x;
        if (y < by0[s]!) by0[s] = y;
        if (x > bx1[s]!) bx1[s] = x;
        if (y > by1[s]!) by1[s] = y;
        bn[s]!++;
      }
    for (let s = 0; s < K; s++) {
      if (!bn[s]) continue;
      const id = s === 0 ? i : nl0 + s - 1;
      st[id * 5] = bx0[s]!;
      st[id * 5 + 1] = by0[s]!;
      st[id * 5 + 2] = bx1[s]! - bx0[s]! + 1;
      st[id * 5 + 3] = by1[s]! - by0[s]! + 1;
      st[id * 5 + 4] = bn[s]!;
    }
    if (!bn[0]) st[i * 5 + 4] = 0;
  }
  return { nl, st: Int32Array.from(st), lab };
}

/**
 * Two pieces joined by a thin bridge (a shadow-filled gap, a pale band) are cut apart: a blob
 * bigger than a piece is opened with a ~1 mm disc; when that leaves two or more piece-sized
 * parts, every pixel of the blob goes to the nearest part (breadth-first through the blob).
 * Truly touching pieces usually survive the opening as one part and stay a flagged clump.
 */
function splitNecks(
  cv: Cv,
  cc: { nl: number; st: Int32Array; lab: Int32Array },
  w: number,
  h: number,
  expAt: (x: number, y: number) => number,
  sppm: number,
): { nl: number; st: Int32Array; lab: Int32Array } {
  const lab = cc.lab;
  const st: number[] = Array.from(cc.st);
  let nl = cc.nl;
  const r = Math.max(1, Math.round(SEG.neckMm * sppm));
  for (let i = 1; i < cc.nl; i++) {
    const expPx = expAt(st[i * 5]! + st[i * 5 + 2]! / 2, st[i * 5 + 1]! + st[i * 5 + 3]! / 2);
    if (st[i * 5 + 4]! < SEG.neckSplitArea * expPx || st[i * 5 + 4]! > SEG.regionArea * expPx) continue;
    const x0 = st[i * 5]!;
    const y0 = st[i * 5 + 1]!;
    const bw = st[i * 5 + 2]!;
    const bh = st[i * 5 + 3]!;
    const roi = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (lab[(y0 + y) * w + x0 + x] === i) roi[y * bw + x] = 255;
    const parts = withScope((sc) => {
      const m = toMat(cv, sc, roi, bw, bh);
      const k = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
      const o = sc.keep(new cv.Mat());
      cv.morphologyEx(m, o, cv.MORPH_OPEN, k);
      const l = sc.keep(new cv.Mat());
      const pst = sc.keep(new cv.Mat());
      const pce = sc.keep(new cv.Mat());
      const n: number = cv.connectedComponentsWithStats(o, l, pst, pce, 8, cv.CV_32S);
      return { n, lab: l.data32S.slice() as Int32Array, st: pst.data32S.slice() as Int32Array };
    });
    const big: number[] = [];
    for (let j = 1; j < parts.n; j++) if (parts.st[j * 5 + 4]! >= SEG.neckPartMin * expPx) big.push(j);
    if (big.length < 2) continue;
    // Multi-source BFS from the big parts through the blob.
    const owner = new Int32Array(bw * bh).fill(-1);
    const queue: number[] = [];
    for (let q = 0; q < bw * bh; q++) {
      const pj = big.indexOf(parts.lab[q]!);
      if (pj >= 0) {
        owner[q] = pj;
        queue.push(q);
      }
    }
    for (let qi = 0; qi < queue.length; qi++) {
      const q = queue[qi]!;
      const x = q % bw;
      const y = (q - x) / bw;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
        const t = yy * bw + xx;
        if (!roi[t] || owner[t]! >= 0) continue;
        owner[t] = owner[q]!;
        queue.push(t);
      }
    }
    const ids = big.map((_, k) => (k === 0 ? i : nl++));
    const boxes = ids.map(() => [Infinity, Infinity, -Infinity, -Infinity, 0]);
    for (let q = 0; q < bw * bh; q++) {
      if (!roi[q] || owner[q]! < 0) continue;
      const x = q % bw;
      const y = (q - x) / bw;
      const b = boxes[owner[q]!]!;
      lab[(y0 + y) * w + x0 + x] = ids[owner[q]!]!;
      b[0] = Math.min(b[0]!, x0 + x);
      b[1] = Math.min(b[1]!, y0 + y);
      b[2] = Math.max(b[2]!, x0 + x);
      b[3] = Math.max(b[3]!, y0 + y);
      b[4] = b[4]! + 1;
    }
    ids.forEach((id, k) => {
      const b = boxes[k]!;
      st[id * 5] = b[0]!;
      st[id * 5 + 1] = b[1]!;
      st[id * 5 + 2] = b[2]! - b[0]! + 1;
      st[id * 5 + 3] = b[3]! - b[1]! + 1;
      st[id * 5 + 4] = b[4]!;
    });
  }
  return { nl, st: Int32Array.from(st), lab };
}

function blobsToPieces(cv: Cv, sc: CvScope, c: BlobCtx): { pieces: FoundPiece[]; regions: FoundRegion[]; expAt: (x: number, y: number) => number } {
  const { img, pieceMask, sppm } = c;
  const { width: w, height: h } = img;
  void sc;
  const cc = withScope((s1) => {
    const m = toMat(cv, s1, pieceMask, w, h);
    const labels = s1.keep(new cv.Mat());
    const stats = s1.keep(new cv.Mat());
    const cents = s1.keep(new cv.Mat());
    const count: number = cv.connectedComponentsWithStats(m, labels, stats, cents, 8, cv.CV_32S);
    return { nl: count, st: stats.data32S.slice() as Int32Array, lab: labels.data32S.slice() as Int32Array };
  });

  // Expected piece area (small px): median of plausible blobs, else the prior.
  const priorPx = c.prior * sppm * sppm;
  const plausible: number[] = [];
  for (let i = 1; i < cc.nl; i++) {
    const a = cc.st[i * 5 + 4]!;
    if (a > 0.5 * priorPx && a < 1.6 * priorPx) plausible.push(a);
  }
  plausible.sort((a, b) => a - b);
  const expPx = plausible.length >= 5 ? plausible[plausible.length >> 1]! : priorPx;
  const expAt = expectedAreaField(cc, w, h, expPx);
  const { nl, st, lab } = peelRegions(cv, splitNecks(cv, cc, w, h, expAt, sppm), w, h, expAt);
  const expOf = (i: number) => expAt(st[i * 5]! + st[i * 5 + 2]! / 2, st[i * 5 + 1]! + st[i * 5 + 3]! / 2);

  // Blobs much bigger than a piece: an assembled area or an object. Loose pieces that merely
  // touch one (knob tips, a corner) are cut off first: an opening with a disc of ~¼ piece side
  // separates them (interlocked pieces stay joined along whole edges); piece-sized parts become
  // blobs of their own. The rest is reported as a region, never traced or counted as pieces.
  const regions: FoundRegion[] = [];
  const isRegion = new Uint8Array(nl);
  const isAssembled = new Uint8Array(nl);
  for (let i = 1; i < nl; i++) {
    if (st[i * 5 + 4]! <= SEG.regionArea * expOf(i)) continue;
    isRegion[i] = 1;
    const outlineImg = withScope((s3) => regionOutline(cv, s3, lab, i, st, w, h, c.factor));
    if (outlineImg.length < 6) continue;
    const outlineMm: number[] = [];
    for (let k = 0; k < outlineImg.length; k += 2) {
      const q = applyH(c.geo.imgToTable, [outlineImg[k]!, outlineImg[k + 1]!]);
      outlineMm.push(q[0], q[1]);
    }
    // An assembled area is printed (varied tones); an object (a phone, a coaster) is mostly plain.
    const hist = new Uint32Array(256);
    let cnt = 0;
    const x0 = st[i * 5]!;
    const y0 = st[i * 5 + 1]!;
    for (let y = y0; y < y0 + st[i * 5 + 3]!; y += 2)
      for (let x = x0; x < x0 + st[i * 5 + 2]!; x += 2) {
        const q = y * w + x;
        if (lab[q] !== i) continue;
        hist[Math.round((c.img.rgb[q * 3]! + 2 * c.img.rgb[q * 3 + 1]! + c.img.rgb[q * 3 + 2]!) / 4)]!++;
        cnt++;
      }
    const pct = (f: number) => {
      let acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v]!;
        if (acc >= f * cnt) return v;
      }
      return 255;
    };
    // Interquartile range: robust to the object's rim and shadow.
    const printed = pct(0.75) - pct(0.25) > SEG.assembledMinIqr;
    const kind = printed && st[i * 5 + 4]! >= SEG.assembledArea * expOf(i) ? 'assembled' : 'object';
    if (kind === 'assembled') isAssembled[i] = 1;
    regions.push({
      kind,
      outlineImg,
      outlineMm,
      areaMm2: polyAreaCentroid(outlineMm).area,
    });
  }

  // Fragments: a piece whose print has a near-white band can fall apart into pieces of a piece.
  // A small blob is joined to a neighbour within ~1.5 mm when the two together are still
  // piece-sized (two whole pieces never are).
  const parent = new Int32Array(nl);
  const gArea = new Float64Array(nl);
  for (let i = 0; i < nl; i++) {
    parent[i] = i;
    gArea[i] = st[i * 5 + 4]!;
  }
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const reach = Math.max(2, Math.round(SEG.fragmentGapMm * sppm));
  const order = Array.from({ length: nl - 1 }, (_, k) => k + 1).sort((a, b) => st[a * 5 + 4]! - st[b * 5 + 4]!);
  for (const i of order) {
    if (isRegion[i] || gArea[find(i)]! >= SEG.fragmentMax * expOf(i)) continue;
    const x0 = Math.max(0, st[i * 5]! - reach);
    const y0 = Math.max(0, st[i * 5 + 1]! - reach);
    const x1 = Math.min(w - 1, st[i * 5]! + st[i * 5 + 2]! - 1 + reach);
    const y1 = Math.min(h - 1, st[i * 5 + 1]! + st[i * 5 + 3]! - 1 + reach);
    // Nearest other blob (chessboard distance ≤ reach) to any pixel of blob i.
    const best = new Map<number, number>();
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const j = lab[y * w + x]!;
        if (j === 0 || j === i || isRegion[j]) continue;
        let d = Infinity;
        for (let dy = -reach; dy <= reach && d > 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -reach; dx <= reach; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w || lab[yy * w + xx] !== i) continue;
            d = Math.min(d, Math.max(Math.abs(dx), Math.abs(dy)));
          }
        }
        if (d <= reach && d < (best.get(j) ?? Infinity)) best.set(j, d);
      }
    const cands = [...best.entries()].sort((a, b) => a[1] - b[1]);
    for (const [j] of cands) {
      const gi = find(i);
      const gj = find(j);
      if (gi === gj) continue;
      if (gArea[gi]! + gArea[gj]! <= SEG.fragmentUnion * expOf(i)) {
        parent[gj] = gi;
        gArea[gi]! += gArea[gj]!;
      }
      break; // only the nearest neighbour
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 1; i < nl; i++) {
    if (isRegion[i]) continue;
    const g = find(i);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(i);
  }
  const closeR = Math.max(1, Math.round(SEG.closeMm * sppm));
  const pieces: FoundPiece[] = [];
  for (const members of groups.values()) {
    let area = 0;
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    for (const i of members) {
      area += st[i * 5 + 4]!;
      bx0 = Math.min(bx0, st[i * 5]!);
      by0 = Math.min(by0, st[i * 5 + 1]!);
      bx1 = Math.max(bx1, st[i * 5]! + st[i * 5 + 2]!);
      by1 = Math.max(by1, st[i * 5 + 1]! + st[i * 5 + 3]!);
    }
    const expHere = expAt((bx0 + bx1) / 2, (by0 + by1) / 2);
    if (area < SEG.minArea * expHere) continue;
    const piece = withScope((s2) => {
      const pad = 3 + closeR;
      const rx0 = Math.max(0, bx0 - pad);
      const ry0 = Math.max(0, by0 - pad);
      const rx1 = Math.min(w, bx1 + pad);
      const ry1 = Math.min(h, by1 + pad);
      const rw = rx1 - rx0;
      const rh = ry1 - ry0;
      const set = new Set(members);
      const roi = new Uint8Array(rw * rh);
      for (let y = ry0; y < ry1; y++) for (let x = rx0; x < rx1; x++) if (set.has(lab[y * w + x]!)) roi[(y - ry0) * rw + (x - rx0)] = 255;
      // Per-piece closing (fills narrow near-white inlets and joins fragments; can't bridge to
      // another piece because only this group's pixels are in the ROI), then hole filling.
      const rm = toMat(cv, s2, roi, rw, rh);
      const k = s2.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * closeR + 1, 2 * closeR + 1)));
      cv.morphologyEx(rm, rm, cv.MORPH_CLOSE, k);
      const filled = fillHoles(cv, s2, rm);
      const fr: Uint8Array = filled.data.slice();
      // What closing + filling added: keep it unless it is mostly plain table. The hollow of a
      // blank has table in the middle (its mouth can be narrower than the closing); a near-white
      // inlet of the print is not table-coloured all the way through.
      const added = new Uint8Array(rw * rh);
      for (let q = 0; q < rw * rh; q++) added[q] = fr[q] && !roi[q] ? 255 : 0;
      const am = toMat(cv, s2, added, rw, rh);
      const al = s2.keep(new cv.Mat());
      const ast = s2.keep(new cv.Mat());
      const ace = s2.keep(new cv.Mat());
      const na: number = cv.connectedComponentsWithStats(am, al, ast, ace, 4, cv.CV_32S);
      const alab: Int32Array = al.data32S.slice();
      const tabN = new Float64Array(na);
      const totN = new Float64Array(na);
      for (let q = 0; q < rw * rh; q++) {
        const i = alab[q]!;
        if (!i) continue;
        totN[i]!++;
        if (c.cls[(ry0 + Math.floor(q / rw)) * w + rx0 + (q % rw)] === TABLE) tabN[i]!++;
      }
      for (let q = 0; q < rw * rh; q++) {
        const i = alab[q]!;
        if (i && tabN[i]! > SEG.addedTableMax * totN[i]!) fr[q] = 0;
      }
      let a2 = 0;
      for (let q = 0; q < rw * rh; q++) {
        // Never take pixels of another blob.
        const y = ry0 + Math.floor(q / rw);
        const x = rx0 + (q % rw);
        const l = lab[y * w + x]!;
        roi[q] = fr[q] && (l === 0 || set.has(l)) ? 255 : 0;
        if (roi[q]) a2++;
      }
      return onePiece(cv, s2, c, roi, [rx0, ry0, rw, rh], a2, expHere);
    });
    if (!piece) continue;
    if ('kind' in piece) regions.push(piece);
    else if (!(piece.flags.weak && inAssembledGap(piece.bboxImg, lab, isAssembled, w, h, c.factor, Math.sqrt(expPx)))) pieces.push(piece);
  }
  return { pieces, regions, expAt };
}

/**
 * The second look (SEG.secondLook): pieces found by their edges (surfaces.ts), added to the ones the colour test found. Pale
 * pieces in the table's colour, the pieces a lamp's shine or a soft shadow had swallowed, and pieces cut off where the table had
 * seemed to end. Then the pieces in heaps, lids and groups by their rims (rimLook); last, print on a box goes, and outlines that miss a
 * part are drawn anew.
 */
function secondLook(
  cv: Cv,
  ctx: BlobCtx,
  { smooth, allowed, grown }: EdgeTable,
  pieces: FoundPiece[],
  regions: FoundRegion[],
  expAt: (x: number, y: number) => number,
  withCheck: boolean,
): SecondLook {
  const { width: w, height: h } = ctx.img;
  const { range } = smooth;
  const f = ctx.factor;
  const c: BlobCtx = { ...ctx, white: ctx.white.slice(), cardZone: ctx.cardZone.slice() };
  for (let p = 0; p < grown.length; p++) if (grown[p]) c.cardZone[p] = 0;
  const piecePx = expAt(w / 2, h / 2);
  const small = (o: number[]) => shrinkOutline(o, f);
  const outlines = pieces.map((p) => small(p.outlineImg));
  const borders = regions.map((r) => small(r.outlineImg));

  // 1. What is left alone: built areas, bigger objects, and the pieces found whole with an edge all round.
  // An area without an edge along much of its border is none of these: a lamp's shine or a soft shadow, with the pieces in it.
  const size = regions.map((r) => polyAreaCentroid(r.outlineImg).area / (f * f) / piecePx);
  const loose = regions.map((_, i) => size[i]! > SEG.secondObject && size[i]! < SEG.softAreaMax && softShare(borders[i]!, range, w, h) >= SEG.softArea);
  const big = regions.map((r, i) => !loose[i] && (r.kind === 'assembled' || size[i]! > SEG.secondObject));
  const soft = pieces.map((p, i) => (p.flags.cut ? 0 : softShare(outlines[i]!, range, w, h)));
  // Looked for again: cut off where the table had seemed to end, or much smaller than a piece (perhaps only its dark half).
  const sizeOf = (p: FoundPiece): number => {
    const { area, cx, cy } = polyAreaCentroid(p.outlineImg);
    return area / (f * f) / expAt(cx / f, cy / f);
  };
  const isPart = (p: FoundPiece) => sizeOf(p) < SEG.secondPart;
  const again = pieces.map((p, i) => (p.flags.cut ? outlines[i]!.some(([x, y]) => near(grown, x, y, w, h)) : isPart(p)));
  const sure = pieces.map((_, i) => soft[i]! <= SEG.doubtSoft && !again[i]);
  const thing = new Uint8Array(w * h);
  borders.forEach((o, i) => {
    if (big[i]) markBuilt(cv, thing, o, smooth.table, w, h, piecePx);
  });
  const taken = thing.slice();
  fillPolygons(
    taken,
    w,
    h,
    outlines.filter((_, i) => sure[i]),
  );

  // 2. Smooth surfaces with an edge all round, then what the table can't flow into.
  const added = new Uint8Array(w * h);
  const isNew = (p: number) => added[p] === 1;
  const isPiece = (p: number) => taken[p] === 1 || added[p] === 1;
  const shut = (p: number) => !allowed[p] || isPiece(p);
  const extra: FoundPiece[] = [];
  const add = (px: number[], onlyFree: boolean) => {
    // Mostly up against a bigger thing: a part of it that its outline missed (a corner of a pack, IMG_9280).
    if (borderAt(px, w, h, thing) > SEG.secondBeside) return;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    for (const p of px) {
      // Real print by its edge all round: the rules for faint blobs (onePiece) don't apply.
      c.white[p] = 1;
      x0 = Math.min(x0, p % w);
      x1 = Math.max(x1, p % w);
      y0 = Math.min(y0, Math.floor(p / w));
      y1 = Math.max(y1, Math.floor(p / w));
    }
    const pad = 3;
    const rx0 = Math.max(0, x0 - pad);
    const ry0 = Math.max(0, y0 - pad);
    const rw = Math.min(w, x1 + 1 + pad) - rx0;
    const rh = Math.min(h, y1 + 1 + pad) - ry0;
    const roi = new Uint8Array(rw * rh);
    for (const p of px) roi[(Math.floor(p / w) - ry0) * rw + (p % w) - rx0] = 255;
    const piece = withScope((s2) => onePiece(cv, s2, c, roi, [rx0, ry0, rw, rh], px.length, expAt((x0 + x1) / 2, (y0 + y1) / 2)));
    // One the photo's edge cuts off is hardly ever a piece (2 of 23 on the owner's photos: the rest is the table's rim, a bag, a bottle …).
    if (!piece || 'kind' in piece || piece.flags.cut) return;
    if (px.filter((p) => c.cls[p] === SHADOW).length > px.length / 2 && softShare(small(piece.outlineImg), range, w, h) >= SEG.dropSoft) return;
    // What is left of a piece just found (its cut side, a part its outline misses) is not another one.
    if (onlyFree && isPart(piece) && borderAt(px, w, h, added) > SEG.secondRest) return;
    extra.push({ ...piece, byEdge: true });
    for (const p of px) added[p] = 1;
  };
  const { pieces: found, table, relief } = pieceSurfaces(c.img, { allowed, smooth, taken, piecePx });
  for (const px of found) add(px, false);
  const flow = tableFlow(w, h, table, shut, relief);
  for (const px of closedAreas(cv, w, h, flow, shut, piecePx)) add(px, true);

  // 3. A shine or a shadow is table, and no object. If not, the area is something else (a bottle, a box) and what was found in it
  // doesn't count.
  const onTable = (p: number) => flow[p] === 1 && !shut(p);
  const lit = regions.map((_, i) => loose[i]! && shareInside(borders[i]!, w, h, onTable) >= SEG.softAreaTable);
  const odd = regions.filter((_, i) => loose[i] && !lit[i]);
  const inOdd = (p: FoundPiece) => {
    const { cx, cy } = polyAreaCentroid(p.outlineImg);
    return odd.some((r) => inPoly(r.outlineImg, cx, cy));
  };
  let good = extra.filter((p) => !inOdd(p));

  // 4. Doubtful outlines. Shading without an edge goes: a patch of the smooth table. Of an old and a new outline of one piece, the one
  // nearer a piece's size stays (a two-coloured piece's half, or all of it). Touching pieces, and those cut off where the table had
  // seemed to end, go when the new ones and the table explain them (IMG_9383, 9263); if not, touching ones stay with all in them.
  const onSmooth = (p: number) => smooth.table[p] === 1;
  const misfit = (p: FoundPiece) => Math.abs(Math.log(sizeOf(p)));
  const holds = (a: FoundPiece, b: FoundPiece) => {
    const { cx, cy } = polyAreaCentroid(b.outlineImg);
    return inPoly(a.outlineImg, cx, cy);
  };
  const stays = (p: FoundPiece, i: number): boolean => {
    if (sure[i]) return true;
    const o = outlines[i]!;
    const isTable = p.flags.cut ? onTable : onSmooth;
    if (p.flags.cut || p.flags.clump) {
      if (shareInside(o, w, h, (q) => isNew(q) || isTable(q)) >= SEG.doubtTable) return false;
      if (!p.flags.cut) good = good.filter((q) => !holds(p, q));
      return true;
    }
    if (soft[i]! >= SEG.dropSoft && shareInside(o, w, h, onSmooth) >= SEG.dropTable) return false;
    const same = good.filter((q) => holds(p, q) || holds(q, p));
    if (same.some((q) => misfit(q) < misfit(p))) return false;
    good = good.filter((q) => !same.includes(q));
    return true;
  };
  // Touching and cut ones first, then from the best fit: no outline goes for a new one that goes itself.
  const order = pieces.map((p, i) => ({ p, i, m: p.flags.cut || p.flags.clump ? -1 : misfit(p) })).sort((a, b) => a.m - b.m);
  const kept = new Set(order.filter(({ p, i }) => stays(p, i)).map(({ p }) => p));
  const keep = pieces.filter((p) => kept.has(p));
  let left = regions.filter((_, i) => !lit[i] && (loose[i] || big[i] || !extra.length || shareInside(borders[i]!, w, h, isNew) < SEG.objectCovered));
  let all = [...keep, ...good];
  // 5. Touching pieces, heaps, and pieces in a lid: by their rims.
  if (SEG.rims) ({ pieces: all, regions: left } = rimLook(cv, c, all, left, expAt, false, range));
  // 6. A box is one object, with all that is printed on it.
  const own = all.map((p) => small(p.outlineImg));
  const maskOf = (o: Vec2[][]) => {
    const m = new Uint8Array(w * h);
    fillPolygons(m, w, h, o);
    return m;
  };
  const mask = maskOf(own);
  const things = plainThings(cv, c.img, smooth, allowed, mask, piecePx, flow);
  const out: SecondLook = { pieces: all, regions: left };
  if (things) {
    out.pieces = withoutPrint(all, own, mask, sizeOf, c.img, things, maskOf(things.outlines));
    // (One that lies in an area of joined pieces is a smooth part of the puzzle there, such as its sky.)
    const joined = maskOf(left.filter((r) => r.kind === 'assembled').map((r) => small(r.outlineImg)));
    const boxes = things.outlines.filter((o) => shareInside(o, w, h, (p) => joined[p] === 1) < SEG.thingJoined);
    const box = maskOf(boxes);
    const isPart = (r: FoundRegion) => r.kind === 'object' && shareInside(small(r.outlineImg), w, h, (p) => box[p] === 1) >= SEG.thingArea;
    out.regions = [...left.map((r): FoundRegion => (isPart(r) ? { ...r, part: true } : r)), ...boxes.map((o) => objectAt(o, f, c.geo.imgToTable))];
  }
  if (!withCheck) return out;
  const maps = checkMaps({ width: w, height: h, rgb: c.img.rgb, range, table, flow, allowed }, Math.sqrt(piecePx));
  out.check = outlineCheck(maps, f);
  out.pieces = redrawn(cv, c, out.pieces, maps, { flow, allowed }, expAt, piecePx);
  return out;
}

/**
 * 7. The outlines that the check doubts, drawn anew (redrawOutline.ts). The new one is taken when it reads as a piece, still has most of the
 * old one in it, and the check finds nothing wrong with it. Else the old one stays. (The "?" itself is given at the end of the scan, with
 * the size of a piece settled.)
 */
function redrawn(
  cv: Cv,
  c: BlobCtx,
  pieces: FoundPiece[],
  maps: CheckMaps,
  { flow, allowed }: Pick<DrawMaps, 'flow' | 'allowed'>,
  expAt: (x: number, y: number) => number,
  piecePx: number,
): FoundPiece[] {
  const f = c.factor;
  const side = Math.sqrt(piecePx);
  const all = pieces.map((p) => toCheck(p, f));
  const { doubt, limit } = judgeOutlines(maps, all, side);
  const right = pieces.map((_, i) => i).filter((i) => doubt[i] === false);
  if (!doubt.includes(true) || right.length < REDRAW.learn) return pieces;
  const { width: w, height: h, rgb } = c.img;
  const outlines = all.map((o) => o.outline);
  const k = maps.k;
  const small = label(
    outlines.map((o) => shrunk(o, k)),
    maps.w,
    maps.h,
  );
  const near = tableColour(maps, small, side / k);
  const tableAt = (x: number, y: number, at: number[]) => near((x + 0.5) / k - 0.5, (y + 0.5) / k - 0.5, at);
  const m: DrawMaps = { width: w, height: h, rgb, flow, allowed, own: label(outlines, w, h), tableAt };
  const colours = learnColours(m, outlines, right, side);
  let work: number = REDRAW.work;
  return pieces.map((p, i) => {
    if (!doubt[i] || work <= 0) return p;
    const o = outlines[i]!;
    const { area, cx, cy } = polyAreaCentroid(o.flat());
    const exp = expAt(cx, cy);
    const drawn = area >= 1 && redrawOutline(m, colours, o, i + 1, Math.sqrt(exp));
    if (!drawn) return p;
    work -= drawn.first.w * drawn.first.h;
    // With what sticks out of the first drawing, if anything does; else, or when that is no good, the first one.
    for (const s of [drawn.more, drawn.first]) {
      if (!s) continue;
      const q = withScope((sc) => onePiece(cv, sc, c, s.roi, [s.x0, s.y0, s.w, s.h], s.area, exp));
      if (!q || 'kind' in q || q.flags.cut || q.flags.clump || (readShape(q.outlineMm)?.quality ?? 0) < READ_OK) continue;
      const inNew = (r: number) => {
        const x = (r % w) - s.x0;
        const y = Math.floor(r / w) - s.y0;
        return x >= 0 && y >= 0 && x < s.w && y < s.h && s.roi[y * s.w + x] === 255;
      };
      if (shareInside(o, w, h, inNew) < SEG.redrawKeep) continue;
      const it: FoundPiece = { ...q, redrawn: p, ...(p.byEdge && { byEdge: true }) };
      const now = outlines.slice();
      now[i] = toCheck(it, f).outline;
      if (judgeOne(maps, now, i, Boolean(it.flags.weak), side, limit) !== false) continue;
      outlines[i] = now[i]!;
      return it;
    }
    return p;
  });
}

type Box = [number, number, number, number];

/** Boxes round plain things with something on them beyond the table: a box lid that lies half on it, a tray next to it. */
function lidsBeside(cv: Cv, c: BlobCtx, range: Uint8Array, piecePx: number): Box[] {
  const { width: w, height: h } = c.img;
  return withScope((sc) => {
    const plain = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const d: Uint8Array = plain.data;
    for (let p = 0; p < d.length; p++) d[p] = c.cardZone[p] && range[p]! <= SEG.lidLevel ? 255 : 0;
    const lab = sc.keep(new cv.Mat());
    const stats = sc.keep(new cv.Mat());
    const n: number = cv.connectedComponentsWithStats(plain, lab, stats, sc.keep(new cv.Mat()), 4, cv.CV_32S);
    const st: Int32Array = stats.data32S.slice();
    const of: Int32Array = lab.data32S.slice();
    const out: Box[] = [];
    for (let i = 1; i < n; i++) {
      if (st[i * 5 + 4]! < SEG.lidMin * piecePx) continue;
      const [x0, y0, bw, bh] = [st[i * 5]!, st[i * 5 + 1]!, st[i * 5 + 2]!, st[i * 5 + 3]!];
      const m = new Uint8Array(bw * bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) m[y * bw + x] = of[(y + y0) * w + x + x0] === i ? 255 : 0;
      // What it has all round it.
      const full: Uint8Array = withScope((s2) => new Uint8Array(fillHoles(cv, s2, toMat(cv, s2, m, bw, bh)).data));
      const holes = new Uint8Array(bw * bh);
      for (let q = 0; q < holes.length; q++) holes[q] = full[q] && !m[q] ? 1 : 0;
      if (boxComponents(holes, bw, bh).some((k) => k.length >= SEG.lidHole * piecePx)) out.push([x0, y0, x0 + bw, y0 + bh]);
    }
    return out;
  });
}

/**
 * Pieces by their rims (rimPieces.ts), where the other looks leave something open: touching pieces, and things too big for a few pieces
 * (heaps, a lid with pieces in it, loose pieces against a built puzzle). With `whole`, in all of the photo: on a rough or patterned table the
 * colours tell too little, and an outline by the rim replaces the one found before.
 */
function rimLook(
  cv: Cv,
  c: BlobCtx,
  pieces: FoundPiece[],
  regions: FoundRegion[],
  expAt: (x: number, y: number) => number,
  whole: boolean,
  range?: Uint8Array,
): { pieces: FoundPiece[]; regions: FoundRegion[] } {
  const { width: w, height: h, rgb } = c.img;
  const f = c.factor;
  const small = (o: number[]) => shrinkOutline(o, f);
  // Where: boxes round what is left open, those that overlap as one.
  const boxes: Box[] = whole ? [[0, 0, w, h]] : [];
  const add = ([x0, y0, x1, y1]: Box) => {
    const pad = SEG.rimAround * Math.sqrt(expAt((x0 + x1) / 2, (y0 + y1) / 2));
    let b: Box = [Math.max(0, Math.floor(x0 - pad)), Math.max(0, Math.floor(y0 - pad)), Math.min(w, Math.ceil(x1 + pad)), Math.min(h, Math.ceil(y1 + pad))];
    for (let i = boxes.length - 1; i >= 0; i--) {
      const a = boxes[i]!;
      if (a[0] >= b[2] || b[0] >= a[2] || a[1] >= b[3] || b[1] >= a[3]) continue;
      b = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
      boxes.splice(i, 1);
      i = boxes.length;
    }
    boxes.push(b);
  };
  const touching = pieces.filter((p) => {
    if (!p.flags.clump || p.flags.cut) return false;
    const { area, cx, cy } = polyAreaCentroid(p.outlineImg);
    return area / (f * f) >= SEG.rimTwo * expAt(cx / f, cy / f);
  });
  // A finished puzzle, and a little more all round it.
  const puzzle = c.puzzle ? grownQuad(small(c.puzzle.corners.flat()), SEG.rimBeside * Math.sqrt(expAt(w / 2, h / 2))) : null;
  const onPuzzle = (x: number, y: number) => puzzle !== null && inPoly(puzzle, x, y);
  /** Of an outline what lies beside the puzzle: all of it, or the stretches of it that do. */
  const beside = (o: Vec2[]): Vec2[][] => {
    const runs: Vec2[][] = [[]];
    for (const q of o)
      if (onPuzzle(q[0], q[1])) runs.push([]);
      else runs[runs.length - 1]!.push(q);
    return runs.filter((r) => r.length > 1);
  };
  // (A marker card looks like one.)
  const lids = (whole || !range || c.cards ? [] : lidsBeside(cv, c, range, expAt(w / 2, h / 2))).filter(
    ([x0, y0, x1, y1]) => !onPuzzle((x0 + x1) / 2, (y0 + y1) / 2),
  );
  if (!whole) {
    const open = [...touching, ...regions.filter((r) => !r.part)].flatMap(({ outlineImg }) => beside(small(outlineImg)));
    for (const o of [...open, ...(c.puzzle?.places ?? []).map((q) => small(q.flat()))]) {
      const xs = o.map((q) => q[0]);
      const ys = o.map((q) => q[1]);
      add([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
    lids.forEach(add);
  }
  if (!boxes.length) return { pieces, regions };
  // Real print by its rim all round: the rules for faint blobs (onePiece) don't apply.
  c = { ...c, white: c.white.slice() };
  // On a rough table its colours don't always tell where it ends (a hand's shadow on a lid): beyond that, only what lies free on bare ground.
  // (Not with marker cards in the photo.)
  const beyond = whole && !c.cards ? { ...c, cardZone: new Uint8Array(w * h) } : null;
  const liesFree = (q: RimPiece) => q.score >= SEG.rimBeyond[0] && q.onGround >= SEG.rimBeyond[1] && !q.tied && !q.shut;
  if (lids.length) {
    c = { ...c, cardZone: c.cardZone.slice() };
    for (const [x0, y0, x1, y1] of lids) for (let y = y0; y < y1; y++) c.cardZone.fill(0, y * w + x0, y * w + x1);
  }
  /** Pixels of the pieces found (`beside`: near a built puzzle), of built ones, and of the ground, on the small image. */
  const found: Array<{ piece: FoundPiece; at: RimPiece; beside: boolean }> = [];
  const own = new Int32Array(w * h);
  /** How much the single outlines found before look like pieces, those that lie in one of the boxes. */
  const before = new Map<FoundPiece, number>();
  const built = new Uint8Array(w * h);
  const ground = new Uint8Array(w * h);
  for (const [x0, y0, x1, y1] of boxes) {
    const bw = x1 - x0;
    const bh = y1 - y0;
    const part = new Uint8Array(bw * bh * 3);
    const table = whole ? undefined : new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      part.set(rgb.subarray(3 * ((y + y0) * w + x0), 3 * ((y + y0) * w + x1)), 3 * y * bw);
      if (table)
        for (let x = 0; x < bw; x++) {
          const k = c.cls[(y + y0) * w + x + x0]!;
          table[y * bw + x] = k === TABLE ? 1 : k === SHADOW ? 2 : 0;
        }
    }
    const old = whole ? [] : pieces.filter((p) => !p.flags.cut && !p.flags.clump);
    const known = old.map((p) => small(p.outlineImg).map(([x, y]) => [x - x0, y - y0] as Vec2));
    const inBox = known.map((o) => o.every(([x, y]) => x > 0 && y > 0 && x < bw - 1 && y < bh - 1));
    const r = rimPieces(cv, {
      known: known.filter((_, i) => inBox[i]),
      img: { width: bw, height: bh, rgb: part },
      table,
      areaAt: (x, y) => expAt(x + x0, y + y0),
      mm: 1 / c.sppm,
    });
    old.filter((_, i) => inBox[i]).forEach((p, i) => before.set(p, r.known[i]!));
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (r.ground[y * bw + x]) ground[(y + y0) * w + x + x0] = 1;
    const mark = (q: RimPiece, to: Uint8Array | Int32Array, v: number) => {
      for (let y = 0; y < q.h; y++) for (let x = 0; x < q.w; x++) if (q.roi[y * q.w + x]) to[(y + y0 + q.y0) * w + x + x0 + q.x0] = v;
    };
    for (const q of r.built) mark(q, built, 1);
    for (const q of r.pieces) {
      const at = { ...q, x0: q.x0 + x0, y0: q.y0 + y0 };
      const exp = r.size * expAt(at.x0 + q.w / 2, at.y0 + q.h / 2);
      // (With a margin: its outline is traced on it.)
      const pad = 3;
      const rx = Math.max(0, at.x0 - pad);
      const ry = Math.max(0, at.y0 - pad);
      const rw = Math.min(w, at.x0 + q.w + pad) - rx;
      const rh = Math.min(h, at.y0 + q.h + pad) - ry;
      const roi = new Uint8Array(rw * rh);
      for (let y = 0; y < q.h; y++) roi.set(q.roi.subarray(y * q.w, (y + 1) * q.w), (y + at.y0 - ry) * rw + at.x0 - rx);
      mark(q, c.white, 1);
      const piece = withScope((sc) => onePiece(cv, sc, beyond && liesFree(q) ? beyond : c, roi, [rx, ry, rw, rh], q.area, exp, false));
      if (!piece || 'kind' in piece || piece.flags.cut) continue;
      const { clump: _c, weak, ...flags } = piece.flags;
      void _c;
      found.push({
        piece: {
          ...piece,
          ...(!whole && { byRim: true as const }),
          flags: { ...flags, ...(weak ? (whole ? { pale: true } : { weak }) : {}), ...(whole ? { checked: true } : {}) },
        },
        at,
        beside: r.built.length > 0,
      });
      mark(q, own, found.length);
    }
  }
  if (!found.length) return { pieces, regions };
  /** The pixels inside an outline. */
  const inside = (o: number[]): Int32Array => {
    const b = polygonBox(small(o), w, h);
    let n = 0;
    if (b) for (const v of b.m) n += v;
    const px = new Int32Array(n);
    n = 0;
    if (b) for (let q = 0; q < b.m.length; q++) if (b.m[q]) px[n++] = (b.y0 + Math.floor(q / b.bw)) * w + b.x0 + (q % b.bw);
    return px;
  };
  /** How many pixels of each piece found lie among these. */
  const votes = (px: Int32Array) => {
    const n = new Map<number, number>();
    for (const p of px) if (own[p]) n.set(own[p]!, (n.get(own[p]!) ?? 0) + 1);
    return n;
  };
  const taken = new Uint8Array(found.length + 1).fill(1);
  const placed = new Uint8Array(found.length + 1);
  // Found before: a single piece stays, and with it the outline it has, but for a clearly better one (on a rough table each new one is).
  const old = new Map<FoundPiece, { px: Int32Array; same: number[] }>();
  for (const p of pieces) {
    if (p.flags.clump && !p.flags.cut) continue;
    const px = inside(p.outlineImg);
    old.set(p, { px, same: [...votes(px)].filter(([i, n]) => n >= SEG.rimSame * Math.min(px.length, found[i - 1]!.at.area)).map(([i]) => i) });
  }
  /** Taken instead of what was found before, a piece or a whole group: these stay then, whatever they lie on or against. */
  const instead = new Uint8Array(found.length + 1).fill(1);
  if (!whole) for (const [p, { same }] of old) for (const i of same) if (found[i - 1]!.at.score <= (before.get(p) ?? 1) + SEG.rimBetter) instead[i] = 0;
  // (Two halves of a piece, but not two pieces, for one.)
  found.forEach(({ at }, k) => {
    const for_ = [...old.values()].filter(({ same }) => same.includes(k + 1));
    if (for_.length > 1 && for_.reduce((n, { px }) => n + px.length, 0) > SEG.rimBoth * at.area) instead[k + 1] = 0;
  });
  for (let more = true; more;) {
    more = false;
    for (const { same } of old.values())
      if (same.some((i) => !instead[i]))
        for (const i of same) {
          more ||= instead[i] === 1;
          instead[i] = 0;
        }
  }
  const again = new Set([...old.values()].flatMap(({ same }) => same));
  for (let i = 1; i <= found.length; i++)
    if (!again.has(i)) {
      instead[i] = 0;
      found[i - 1]!.piece.rimOnly = true;
    } else if (instead[i]) placed[i] = 1;
    else taken[i] = 0;
  // On a rough table the first look also takes a gap between pieces for one: most of such an outline is ground, or lies in the new ones round it.
  const isGap = (px: Int32Array) => {
    const inNew = px.reduce((n, p) => n + (own[p] && taken[own[p]!] ? 1 : 0), 0);
    return inNew >= SEG.rimGap[0] * px.length && inNew + px.reduce((n, p) => n + (ground[p] && !own[p] ? 1 : 0), 0) >= SEG.rimGap[1] * px.length;
  };
  if (!whole) for (const [p, { same }] of old) if (same.length === 1 && instead[same[0]!]) found[same[0]! - 1]!.piece.first ??= p;
  /** The shape of no piece: letters on a box have rims all round, too. (Those of pieces that read badly fit 0.13 to 0.77.) */
  const fitsNone = (p: FoundPiece) => {
    const { quality, fit } = readShape(p.outlineMm) ?? { quality: 0, fit: 0 };
    return quality < SEG.rimFit[0] && fit < SEG.rimFit[1];
  };
  /** On a rough table with many pieces found by their rims, and how big these are. */
  const isMany = whole && found.length >= SEG.rimMany;
  const usual = found.map((q) => q.piece.areaMm2).sort((a, b) => a - b)[found.length >> 1]!;
  /** With bare ground nearly all round and a hard edge: a thing that lies on the table (touching pieces read as none), no wall and no soft shadow. */
  const standsClear = (p: FoundPiece) =>
    borderAt([...inside(p.outlineImg)], w, h, ground) >= SEG.rimClear[0] &&
    quantile(
      acrossEdge(c.img, small(p.outlineImg)).map(
        ({ line }) => Math.max(...line.slice(2).map((v, k) => Math.abs(v - line[k]!))) / Math.max(1, (line[0]! + line[10]!) / 2),
      ),
      0.5,
    ) >= SEG.rimClear[1];
  /** There, an outline without a rim that doesn't look like a piece in the least, as on a lid's wall. */
  const isNone = (p: FoundPiece) =>
    isMany && !p.flags.cut && ((readShape(p.outlineMm)?.quality ?? 0) < SEG.rimNone || fitsNone(p) || p.areaMm2 < SEG.rimSmall * usual) && !standsClear(p);
  const stay = pieces.filter((p) => {
    const o = old.get(p);
    if (!o) return !isNone(p);
    return !(o.same.length ? o.same.some((i) => instead[i]) : whole && (isGap(o.px) || isNone(p)));
  });
  /** Not taken after all. */
  const leave = (i: number) => {
    if (!instead[i]) taken[i] = 0;
  };
  const isOld = new Uint8Array(w * h);
  for (const p of stay) for (const q of old.get(p)?.px ?? []) isOld[q] = 1;
  const extra: FoundPiece[] = [];
  /**
   * What is left of these pixels without the pieces found and the ground: its area, the bits of it that can be touching pieces still, and how
   * much of it is in none of these (once they were asked for).
   */
  const rest = (px: Int32Array): { area: number; parts: () => FoundPiece[]; dropped: () => number } => {
    const boxOf = (ps: ArrayLike<number> & Iterable<number>, pad: number): Box => {
      let [x0, y0, x1, y1] = [w, h, 0, 0];
      for (const p of ps) {
        x0 = Math.min(x0, p % w);
        x1 = Math.max(x1, p % w);
        y0 = Math.min(y0, Math.floor(p / w));
        y1 = Math.max(y1, Math.floor(p / w));
      }
      return [Math.max(0, x0 - pad), Math.max(0, y0 - pad), Math.min(w, x1 + 1 + pad), Math.min(h, y1 + 1 + pad)];
    };
    const [x0, y0, x1, y1] = boxOf(px, 1);
    const bw = x1 - x0;
    const free = new Uint8Array(bw * (y1 - y0));
    for (const p of px) if (!(own[p] && taken[own[p]!]) && !ground[p] && !isOld[p]) free[(Math.floor(p / w) - y0) * bw + (p % w) - x0] = 1;
    // Without the thin rims left round the pieces taken out.
    const thick = boxMorph(boxMorph(free, bw, y1 - y0, -2), bw, y1 - y0, 2);
    for (let q = 0; q < thick.length; q++) thick[q]! &= free[q]!;
    const bits = boxComponents(thick, bw, y1 - y0).map((c) => c.map((q) => (Math.floor(q / bw) + y0) * w + (q % bw) + x0));
    let dropped = 0;
    const no = (ps: number[]): [] => {
      dropped += ps.length;
      return [];
    };
    return {
      area: bits.reduce((sum, b) => sum + b.length, 0),
      dropped: () => dropped,
      parts: () =>
        bits.flatMap((ps) => {
          const [rx, ry, r1, r2] = boxOf(ps, 3);
          const exp = expAt((rx + r1) / 2, (ry + r2) / 2);
          if (ps.length < SEG.rimRest * exp) return no(ps);
          const rw = r1 - rx;
          const rh = r2 - ry;
          const roi = new Uint8Array(rw * rh);
          for (const p of ps) roi[(Math.floor(p / w) - ry) * rw + (p % w) - rx] = 255;
          const piece = withScope((sc) => onePiece(cv, sc, c, roi, [rx, ry, rw, rh], ps.length, exp, false));
          return piece && !('kind' in piece) && !piece.flags.cut ? [{ ...piece, flags: { ...piece.flags, clump: true }, rest: true as const }] : no(ps);
        }),
    };
  };
  // An outline replaced may have held another piece, too.
  for (const { px, same } of old.values()) if (same.some((i) => instead[i])) extra.push(...rest(px).parts());
  const inIt = (px: Int32Array) => {
    const here = [...votes(px)].filter(([i, n]) => taken[i] && n >= SEG.rimIn * found[i - 1]!.at.area).map(([i]) => i);
    for (const i of here) placed[i] = 1;
    return here;
  };
  /** Whether a bit of ground at least this big (px) lies inside an outline. */
  const bare = (o: number[], min: number): boolean => {
    const b = polygonBox(small(o), w, h);
    if (!b) return false;
    const m = b.m.map((v, q) => (v && ground[(b.y0 + Math.floor(q / b.bw)) * w + b.x0 + (q % b.bw)] ? 1 : 0));
    return boxComponents(boxMorph(m, b.bw, b.bh, -1), b.bw, b.bh).some((k) => k.length >= min);
  };
  /** Not joined to anything, and nearly all round it is the table. */
  const apart = (q: RimPiece) => !q.tied && !q.shut && q.onGround >= SEG.rimOpen && q.unknown <= SEG.rimUnknown;
  /** Pieces on something else than the table, a lid: print is no piece. */
  const onThing = (here: number[]) => {
    const clean = here.filter((i) => (readShape(found[i - 1]!.piece.outlineMm)?.quality ?? 0) >= READ_OK);
    const tray = clean.length >= SEG.trayMin && clean.length >= SEG.trayShare * here.length;
    const outline = (i: number) => small(found[i - 1]!.piece.outlineImg);
    const mask = new Uint8Array(w * h);
    if (!tray) fillPolygons(mask, w, h, here.map(outline));
    for (const i of here) if (!clean.includes(i) || (!tray && (!apart(found[i - 1]!.at) || printOn(c.img, outline(i), mask) !== 'no'))) leave(i);
  };
  const keep = stay.flatMap((p) => {
    if (!p.flags.clump || p.flags.cut) return p;
    const px = inside(p.outlineImg);
    const here = inIt(px);
    if (!here.length) return p;
    const own = here.map((i) => found[i - 1]!);
    const [x, y] = [px[px.length >> 1]! % w, Math.floor(px[px.length >> 1]! / w)];
    // "Ground" inside it about as big as a piece can be a piece in the table's colour: then it is cut by its shape, as before.
    if (bare(p.outlineImg, SEG.rimBare * expAt(x, y))) {
      here.forEach(leave);
      return p;
    }
    const more = rest(px);
    const left = more.parts();
    const many = own.length + left.reduce((n, q) => n + Math.max(1, Math.round(polyAreaCentroid(q.outlineImg).area / (f * f) / expAt(x, y))), 0);
    if (
      many > 1 &&
      own.every((q) => q.at.score >= SEG.rimSure) &&
      !(left.length && own.length < 2) &&
      more.dropped() < SEG.rimRest * expAt(x, y) &&
      Math.abs(many - px.length / expAt(x, y)) <= SEG.rimCount * own.length
    ) {
      for (const i of here) instead[i] = 1;
      extra.push(...left);
      return [];
    }
    // Not clear enough: cut by its shape first, else these.
    here.forEach(leave);
    return { ...p, apart: [...here.filter((i) => !instead[i]).map((i) => found[i - 1]!.piece), ...left] };
  });
  // The smallest thing first: a heap on a sheet of paper, then the sheet. Pieces that one of them has settled stay.
  const gone = new Set<FoundRegion>();
  const byArea = regions.map((r) => ({ r, area: polyAreaCentroid(r.outlineImg).area })).sort((a, b) => a.area - b.area);
  for (const { r, area: full } of byArea) {
    const px = inside(r.outlineImg);
    const here = inIt(px);
    if (!here.length) continue;
    const { cx, cy } = polyAreaCentroid(r.outlineImg);
    const area = here.reduce((sum, i) => sum + found[i - 1]!.at.area, 0);
    const isBuilt = r.kind === 'assembled' && (onPuzzle(cx / f, cy / f) || px.some((p) => built[p]));
    if (full < SEG.rimCoin * f * f * expAt(cx / f, cy / f) && full > RIMS.filled * hullArea(r.outlineImg)) here.forEach(leave);
    else if (isBuilt) {
      // Loose pieces lying against a built puzzle: none that may be built in.
      for (const i of here) if (!apart(found[i - 1]!.at)) leave(i);
    } else {
      const more = rest(px);
      if (here.length > 1 && area >= SEG.rimHeap * (area + more.area)) {
        extra.push(...more.parts());
        gone.add(r);
      } else onThing(here);
    }
    for (const i of here) if (taken[i]) instead[i] = 1;
  }
  const left = regions.filter((r) => !gone.has(r));
  for (const [x0, y0, x1, y1] of lids) {
    const here = found.flatMap(({ at }, i) => {
      const [x, y] = [at.x0 + at.w / 2, at.y0 + at.h / 2];
      return taken[i + 1] && !placed[i + 1] && x > x0 && x < x1 && y > y0 && y < y1 ? [i + 1] : [];
    });
    for (const i of here) placed[i] = 1;
    onThing(here);
  }
  // Beside these, on a smooth table, only what can't be anything else: the other looks have seen to the rest.
  const free = ({ at, beside }: (typeof found)[number]) => at.score >= SEG.rimFree && !at.tied && !at.shut && !beside;
  const take = found.filter((q, i) => taken[i + 1] && (whole ? !isMany || q.at.onGround >= SEG.rimClear[0] || !fitsNone(q.piece) : placed[i + 1] || free(q)));
  return { pieces: [...keep, ...take.map((q) => q.piece), ...extra], regions: left };
}

/** Four corners, each moved out from their middle by about `by` px across and down, as a flat outline. */
function grownQuad(q: Vec2[], by: number): number[] {
  const mx = q.reduce((n, p) => n + p[0], 0) / q.length;
  const my = q.reduce((n, p) => n + p[1], 0) / q.length;
  return q.flatMap(([x, y]) => {
    const d = Math.hypot(x - mx, y - my) || 1;
    const k = 1 + (Math.SQRT2 * by) / d;
    return [mx + k * (x - mx), my + k * (y - my)];
  });
}

/** An outline in photo px, on the photo shrunk by f. */
function shrinkOutline(o: number[], f: number): Vec2[] {
  const r: Vec2[] = [];
  for (let i = 0; i < o.length; i += 2) r.push([(o[i]! + 0.5) / f - 0.5, (o[i + 1]! + 0.5) / f - 0.5]);
  return r;
}

/** An outline for the check, on the photo shrunk by f. */
const toCheck = ({ outlineImg, flags, redrawn }: Pick<FoundPiece, 'outlineImg' | 'flags' | 'redrawn'>, f: number): Outlined => ({
  outline: shrinkOutline(outlineImg, f),
  single: !flags.cut && !flags.clump && !flags.checked,
  pale: Boolean(flags.weak),
  redrawn: Boolean(redrawn),
});

/** The check of a photo's outlines. Made here, not in secondLook: it lives on until the scan ends, and must not keep that function's maps. */
function outlineCheck(maps: CheckMaps, f: number): OutlineCheck {
  return {
    doubtful: (pieces, sidePx) =>
      judgeOutlines(
        maps,
        pieces.map((p) => toCheck(p, f)),
        sidePx / f,
      ).doubt,
    empty: (spots) =>
      emptySpots(
        maps,
        spots.map((o) => shrinkOutline(o, f)),
      ),
  };
}

/** Share of an area's border that has a pixel of the mask within 6 px outside it. */
function borderAt(px: number[], w: number, h: number, mask: Uint8Array): number {
  const inside = new Set(px);
  let n = 0;
  let hits = 0;
  for (const p of px)
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      let x = (p % w) + dx;
      let y = Math.floor(p / w) + dy;
      if (x >= 0 && y >= 0 && x < w && y < h && inside.has(y * w + x)) continue;
      n++;
      for (let d = 0; d < 6 && x >= 0 && y >= 0 && x < w && y < h; d++, x += dx, y += dy)
        if (mask[y * w + x]) {
          hits++;
          break;
        }
    }
  return n ? hits / n : 0;
}

/** Share of the pixels inside an outline (small-image px) for which `of` holds. */
function shareInside(o: Vec2[], w: number, h: number, of: (p: number) => boolean): number {
  const b = polygonBox(o, w, h);
  if (!b) return 0;
  let n = 0;
  let k = 0;
  for (let q = 0; q < b.m.length; q++) {
    if (!b.m[q]) continue;
    n++;
    if (of((b.y0 + Math.floor(q / b.bw)) * w + b.x0 + (q % b.bw))) k++;
  }
  return k / Math.max(1, n);
}

/** An object by its outline on the small image, which is the photo shrunk by f. */
function objectAt(o: Vec2[], f: number, imgToTable: Mat3): FoundRegion {
  const outlineImg = o.flatMap(([x, y]) => [(x + 0.5) * f - 0.5, (y + 0.5) * f - 0.5]);
  const outlineMm = o.flatMap(([x, y]) => applyH(imgToTable, [(x + 0.5) * f - 0.5, (y + 0.5) * f - 0.5]));
  return { kind: 'object', outlineImg, outlineMm, areaMm2: polyAreaCentroid(outlineMm).area };
}

/**
 * Leaves out print on a plain thing (surfaces.ts plainThings), such as the letters and pictures on the puzzle's box. In a tray or
 * a box lid most single outlines read as pieces: there all of them stay. On anything else only those of the first look do that read
 * cleanly and aren't print themselves (printOn), and touching ones beside single ones that all are pieces; none that is cut off.
 * `outlines`: the pieces' on the small image, `mask` what is inside them, and `inThing` what is inside the outlines of the things: a
 * piece that leans on a box has it, or its shadow, on one side only, but doesn't lie on it.
 */
function withoutPrint(
  pieces: FoundPiece[],
  outlines: Vec2[][],
  mask: Uint8Array,
  sizeOf: (p: FoundPiece) => number,
  img: SmallRgb,
  things: PlainThings,
  inThing: Uint8Array,
): FoundPiece[] {
  const { width: w, height: h } = img;
  // The thing each outline lies on (much of a ring a little outside it), and what it looks like there.
  const on = outlines.map((o, i) => {
    const { cx, cy } = polyAreaCentroid(o.flat());
    const votes = new Map<number, number>();
    let ring = 0;
    let hits = 0;
    let thing = 0;
    for (const [x, y] of o) {
      const d = Math.hypot(x - cx, y - cy) || 1;
      const xi = Math.round(x + ((x - cx) / d) * SEG.thingRing);
      const yi = Math.round(y + ((y - cy) / d) * SEG.thingRing);
      if (xi < 0 || yi < 0 || xi >= w || yi >= h || mask[yi * w + xi]) continue;
      ring++;
      const t = things.at(xi, yi);
      if (!t) continue;
      hits++;
      votes.set(t, (votes.get(t) ?? 0) + 1);
      if (votes.get(t)! > (votes.get(thing) ?? 0)) thing = t;
    }
    if (!hits || hits < SEG.thingShare * ring || shareInside(o, w, h, (p) => inThing[p] === 1) < SEG.thingArea) return null;
    const rd = readShape(pieces[i]!.outlineMm);
    const clean = !!rd && rd.quality >= READ_OK;
    return { thing, clean, print: clean ? printOn(img, o, mask) : 'yes' };
  });
  // Touching pieces say nothing about what they lie on. Two of them can be under the finder's own limit for `clump`.
  const single = pieces.map((p) => {
    const long = Math.max(...p.sizeMm) > SEG.thingLong * Math.min(...p.sizeMm);
    return !p.flags.clump && sizeOf(p) <= (long ? 1 : SURF.areaMax);
  });
  return pieces.filter((p, i) => {
    const e = on[i];
    if (!e) return true;
    const there = on.filter((a, k) => a?.thing === e.thing && single[k]).map((a) => a!);
    const clean = there.filter((a) => a.clean).length;
    if (clean >= SEG.trayMin && clean >= SEG.trayShare * there.length) return true;
    const others = on.filter((a, k) => a && single[k] && !a.clean && things.group(a.thing) === things.group(e.thing)).length;
    const sure = there.some((a) => a.print === 'no');
    const isPiece = (a: typeof e) => a.print === 'no' || (others < SEG.printMin && (a.print === 'perhaps' || (a.print === 'flat' && sure)));
    const stays = single[i] || e.print === 'no' ? isPiece(e) : there.length > 0 && there.every(isPiece);
    return stays && !p.byEdge && !p.flags.cut;
  });
}

/** Without the outlines that are no pieces (notPieces.ts): a coin, what has one in it and only table besides, and patches of bare table. */
function onlyPieces(cv: Cv, { img, factor: f, sppm, prior }: BlobCtx, pieces: FoundPiece[]): Pick<SecondLook, 'pieces' | 'coins'> {
  const outlines = pieces.map((p) => shrinkOutline(p.outlineImg, f));
  const inside = new Uint8Array(img.width * img.height);
  fillPolygons(inside, img.width, img.height, outlines);
  const coins = coinsAt(
    cv,
    img,
    pieces.map((p, i) => ({ o: outlines[i]!, flags: p.flags })),
    sppm,
  );
  const table = bareTable(img, outlines, inside);
  const gone = (p: FoundPiece, i: number) =>
    table[i] || isRound(p.outlineImg) || coins.some((c) => isOnCoin(img, outlines[i]!, inside, c, sppm, prior * sppm * sppm));
  return {
    pieces: pieces.filter((p, i) => p.flags.cut || !gone(p, i)),
    coins: coins.map((c) => ({ x: (c.x + 0.5) * f - 0.5, y: (c.y + 0.5) * f - 0.5, r: c.r * f })),
  };
}

/** Whether an outline on a box that reads as a piece is printed on it (SEG.printLetters …). `mask`: all outlines. */
function printOn({ width: w, height: h, rgb }: SmallRgb, o: Vec2[], mask: Uint8Array): 'yes' | 'flat' | 'perhaps' | 'no' {
  const b = polygonBox(o, w, h);
  if (!b) return 'yes';
  const depth: number[] = [];
  const around: number[][] = [[], [], []];
  const inside = b.m.slice();
  for (const across of acrossEdge({ width: w, height: h, rgb }, o)) {
    const { x, y, nx, ny } = across;
    depth.push(lineDepth(across));
    const xo = Math.round(x + 6 * nx);
    const yo = Math.round(y + 6 * ny);
    if (xo >= 0 && yo >= 0 && xo < w && yo < h && !mask[yo * w + xo]) for (let c = 0; c < 3; c++) around[c]!.push(rgb[(yo * w + xo) * 3 + c]!);
    // Its inside without the edge.
    for (let v = Math.max(0, Math.round(y) - 3 - b.y0); v <= Math.min(b.bh - 1, Math.round(y) + 3 - b.y0); v++)
      for (let u = Math.max(0, Math.round(x) - 3 - b.x0); u <= Math.min(b.bw - 1, Math.round(x) + 3 - b.x0); u++) inside[v * b.bw + u] = 0;
  }
  const box = around.map((v) => quantile(v, 0.5));
  const own: number[][] = [[], [], []];
  let like = 0;
  for (let q = 0; q < inside.length; q++) {
    if (!inside[q]) continue;
    const p = ((b.y0 + Math.floor(q / b.bw)) * w + b.x0 + (q % b.bw)) * 3;
    let far = 0;
    for (let c = 0; c < 3; c++) {
      own[c]!.push(rgb[p + c]!);
      far = Math.max(far, Math.abs(rgb[p + c]! - box[c]!));
    }
    if (far <= SEG.printLike) like++;
  }
  const spread = Math.max(...own.map((v) => quantile(v, 0.9) - quantile(v, 0.1)));
  if (!own[0]!.length || (like >= SEG.printLetters * own[0]!.length && spread >= SEG.printInk)) return 'yes';
  if (quantile(depth, 0.9) >= SEG.printDepth) return 'no';
  const [r, g, bl] = own.map((v) => quantile(v, 0.5));
  const dark = (r! + 2 * g! + bl!) / 4 < SEG.printDark;
  return !dark && spread < SEG.printFlat ? 'flat' : 'perhaps';
}

/**
 * A pale blob in a small gap of an assembled area (a near-white patch of the print, like a white
 * dress in the finished puzzle, IMG_9272): most of a ring a little outside it belongs to that
 * area. A pale loose piece lies on the table, in the open or in a frame's larger hole.
 */
function inAssembledGap(bboxImg: number[], lab: Int32Array, isAssembled: Uint8Array, w: number, h: number, factor: number, sidePx: number): boolean {
  const d = SEG.gapRing * sidePx;
  const x0 = bboxImg[0]! / factor - d;
  const y0 = bboxImg[1]! / factor - d;
  const x1 = (bboxImg[0]! + bboxImg[2]!) / factor + d;
  const y1 = (bboxImg[1]! + bboxImg[3]!) / factor + d;
  let n = 0;
  let inA = 0;
  const at = (x: number, y: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) return;
    n++;
    if (isAssembled[lab[yi * w + xi]!]) inA++;
  };
  const steps = 64;
  for (let k = 0; k < steps; k++) {
    const t = k / steps;
    at(x0 + t * (x1 - x0), y0);
    at(x1, y0 + t * (y1 - y0));
    at(x1 - t * (x1 - x0), y1);
    at(x0, y1 - t * (y1 - y0));
  }
  return n > 0 && inA >= SEG.gapShare * n;
}

/**
 * Expected single-piece area (small px²) across the photo: a phone that isn't quite flat sees
 * nearer pieces bigger. A trimmed plane fit of log(area) over piece-sized blobs (0.5–2 × the
 * median), clamped to 0.6–1.6 × the median; the median everywhere when there are < 12 blobs.
 */
function expectedAreaField(cc: { nl: number; st: Int32Array }, w: number, h: number, med: number): (x: number, y: number) => number {
  let pts: Array<{ x: number; y: number; l: number }> = [];
  for (let i = 1; i < cc.nl; i++) {
    const a = cc.st[i * 5 + 4]!;
    if (a < 0.5 * med || a > 2 * med) continue;
    pts.push({ x: (cc.st[i * 5]! + cc.st[i * 5 + 2]! / 2) / w - 0.5, y: (cc.st[i * 5 + 1]! + cc.st[i * 5 + 3]! / 2) / h - 0.5, l: Math.log(a) });
  }
  if (pts.length < 12) return () => med;
  let f: number[] = [Math.log(med), 0, 0];
  for (let iter = 0; iter < 3; iter++) {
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
    const sol = solve3x3(A, r);
    if (!sol) break;
    f = sol;
    const res = pts.map((p) => p.l - (f[0]! + f[1]! * p.x + f[2]! * p.y));
    const sorted = res.map(Math.abs).sort((a, b) => a - b);
    const mad = (sorted[sorted.length >> 1] ?? 0) * 1.48 || 1e-6;
    const kept = pts.filter((_, i) => Math.abs(res[i]!) < 2.5 * mad);
    if (kept.length === pts.length || kept.length < 12) break;
    pts = kept;
  }
  return (x: number, y: number) => {
    const v = Math.exp(f[0]! + f[1]! * (x / w - 0.5) + f[2]! * (y / h - 0.5));
    return Math.min(1.6 * med, Math.max(0.6 * med, v));
  };
}

function solve3x3(A: number[][], b: number[]): number[] | null {
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const k = M[r]![c]! / M[c]![c]!;
      for (let j = c; j < 4; j++) M[r]![j]! -= k * M[c]![j]!;
    }
  }
  return [M[0]![3]! / M[0]![0]!, M[1]![3]! / M[1]![1]!, M[2]![3]! / M[2]![2]!];
}

/** Outer outline (photo px) of component `id` of a label image. */
function regionOutline(cv: Cv, sc: CvScope, lab: Int32Array, id: number, st: Int32Array, w: number, h: number, factor: number): number[] {
  const x0 = Math.max(0, st[id * 5]! - 1);
  const y0 = Math.max(0, st[id * 5 + 1]! - 1);
  const x1 = Math.min(w, st[id * 5]! + st[id * 5 + 2]! + 1);
  const y1 = Math.min(h, st[id * 5 + 1]! + st[id * 5 + 3]! + 1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  const roi = new Uint8Array(rw * rh);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (lab[y * w + x] === id) roi[(y - y0) * rw + (x - x0)] = 255;
  const m = toMat(cv, sc, roi, rw, rh);
  const contours = sc.keep(new cv.MatVector());
  const hier = sc.keep(new cv.Mat());
  cv.findContours(m, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
  let best: Mat = null;
  let bestA = 0;
  const n: number = contours.size();
  for (let k = 0; k < n; k++) {
    const ct = sc.keep(contours.get(k));
    const a = cv.contourArea(ct);
    if (a > bestA) {
      bestA = a;
      best = ct;
    }
  }
  if (!best) return [];
  const ap = sc.keep(new cv.Mat());
  cv.approxPolyDP(best, ap, 1.0, true);
  const d: Int32Array = ap.data32S.slice();
  const out: number[] = [];
  for (let k = 0; k < d.length; k += 2) out.push((x0 + d[k]! + 0.5) * factor - 0.5, (y0 + d[k + 1]! + 0.5) * factor - 0.5);
  return out;
}

/**
 * White pieces in onePiece's weak-clump rule: at least whiteKeepShare white-step print, and no bigger
 * than its white-step patches can be (whiteMaxArea pieces each). On the skyline photos these are single
 * white pieces a little over a piece's size with their shadow (1.2–1.7, one patch each) and touching
 * pairs; a big plain white thing is not.
 */
function whitePieces(
  marks: Uint8Array,
  roi: Uint8Array,
  rx0: number,
  ry0: number,
  rw: number,
  rh: number,
  w: number,
  whiteN: number,
  area: number,
  expPx: number,
): boolean {
  if (whiteN < SEG.whiteKeepShare * area) return false;
  const m = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) if (roi[y * rw + x] && marks[(ry0 + y) * w + rx0 + x] === 1) m[y * rw + x] = 1;
  const patches = boxComponents(m, rw, rh).filter((c) => c.length >= SEG.whiteMinArea * expPx).length;
  return patches >= 1 && area <= patches * SEG.whiteMaxArea * expPx;
}

function onePiece(
  cv: Cv,
  sc: CvScope,
  c: BlobCtx,
  roi: Uint8Array,
  box: [number, number, number, number],
  area: number,
  expPx: number,
  /** Its fine texture may tell where it ends (traceOutline). Not for pieces told apart from others: those have it, too. */
  texture = true,
): FoundPiece | FoundRegion | null {
  const { img, cls, cardZone, glare, geo, factor, W, H } = c;
  const { width: w, height: h } = img;
  const [rx0, ry0, rw, rh] = box;
  const rx1 = rx0 + rw;
  const ry1 = ry0 + rh;

  // Flags and statistics on the small image.
  let nearCard = false;
  let strongN = 0;
  let whiteN = 0;
  let glareIn = 0;
  let glareRing = 0;
  let ringN = 0;
  let touchesEdge = false;
  let sx = 0;
  let sy = 0;
  for (let y = ry0; y < ry1; y++)
    for (let x = rx0; x < rx1; x++) {
      if (!roi[(y - ry0) * rw + (x - rx0)]) continue;
      const p = y * w + x;
      if (cls[p] === STRONG) strongN++;
      if (c.white[p] === 1) whiteN++;
      if (glare[p]) glareIn++;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesEdge = true;
      sx += x;
      sy += y;
    }
  const tC = performance.now();
  // Ring of 2 px around the blob: card zone, glare.
  for (let y = ry0; y < ry1; y++)
    for (let x = rx0; x < rx1; x++) {
      const q = (y - ry0) * rw + (x - rx0);
      if (roi[q]) continue;
      let near = false;
      for (let dy = -2; dy <= 2 && !near; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const yy = y - ry0 + dy;
          const xx = x - rx0 + dx;
          if (yy >= 0 && xx >= 0 && yy < rh && xx < rw && roi[yy * rw + xx]) {
            near = true;
            break;
          }
        }
      if (!near) continue;
      ringN++;
      const p = y * w + x;
      if (cardZone[p]) nearCard = true;
      if (glare[p]) glareRing++;
    }

  c.prof.flags += performance.now() - tC;
  // Outline at full resolution (wall band removed), traced on a sub-pixel membership map.
  const cxs = sx / Math.max(1, area);
  const cys = sy / Math.max(1, area);
  const cImg: Vec2 = [(cxs + 0.5) * factor - 0.5, (cys + 0.5) * factor - 0.5];
  const tA = performance.now();
  const traced = traceOutline(cv, sc, c, roi, rx0, ry0, rw, rh, geo.wallShift(cImg), texture);
  c.prof.outline += performance.now() - tA;
  if (!traced) return null;
  const { outlineImg, solidity, edgeSharp } = traced;
  // No sharp edge anywhere: a soft shadow or a reflection, not a piece.

  if (edgeSharp < SEG.minEdgeSharp) return null;
  if (outlineImg.length < 6) return null;

  // Table coordinates through the top plane.
  const outlineMm: number[] = [];
  for (let k = 0; k < outlineImg.length; k += 2) {
    const q = applyH(geo.imgToTop, [outlineImg[k]!, outlineImg[k + 1]!]);
    outlineMm.push(q[0], q[1]);
  }
  const { area: areaMm2, cx, cy } = polyAreaCentroid(outlineMm);
  const rect = minAreaRect(outlineMm);

  // Colour of the printed face (inside the blob, away from its edge), relative to the table.
  const tB = performance.now();
  const colour = faceColour(c, roi, [rx0, ry0, rw, rh]);
  c.prof.colour += performance.now() - tB;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let k = 0; k < outlineImg.length; k += 2) {
    minX = Math.min(minX, outlineImg[k]!);
    maxX = Math.max(maxX, outlineImg[k]!);
    minY = Math.min(minY, outlineImg[k + 1]!);
    maxY = Math.max(maxY, outlineImg[k + 1]!);
  }

  const strongShare = strongN / Math.max(1, area);
  const flags: PieceFlags = {};
  if (touchesEdge || nearCard || minX < 1 || minY < 1 || maxX > W - 2 || maxY > H - 2) flags.cut = true;
  // Not a piece's shape (a remote, a coaster, a phone): too convex or too elongated. Pieces have
  // knobs and blanks (solidity ≈ 0.75–0.92) and are near-square (aspect ≤ ~1.5 with knobs).
  const aspect = Math.max(rect.size[0], rect.size[1]) / Math.max(1e-6, Math.min(rect.size[0], rect.size[1]));
  const relA = area / expPx;
  if (
    !flags.cut &&
    ((relA <= SEG.clumpArea && (solidity > SEG.objectSolidity || aspect > SEG.objectAspect)) ||
      (relA > SEG.clumpArea && (solidity > SEG.objectSolidity || aspect > 3)))
  ) {
    return { kind: 'object', outlineImg, outlineMm, areaMm2 };
  }
  if (glareIn > 0.01 * area || glareRing > 0.08 * Math.max(1, ringN)) flags.glare = true;
  const rel = area / expPx;
  // Too big, big and not solid, or longer than any piece: probably more than one piece (or a
  // piece with something attached): "spread these apart".
  const expSideMm = Math.sqrt(expPx) / c.sppm;
  if (rel > SEG.clumpArea || (rel > SEG.clumpSolidArea && solidity < SEG.clumpSolidity) || Math.max(rect.size[0], rect.size[1]) > SEG.clumpLength * expSideMm)
    flags.clump = true;
  if (strongShare < 0.25) flags.weak = true;
  // Bigger than a piece with hardly any clear print: a grey/plain object (a display, a lid), or
  // pale pieces we can't separate anyway. Not reported as pieces.
  // …but white pieces, each found by its sharp step (SEG.whiteStep), are pieces (M10 part 3: three on
  // IMG_9375, a little over a piece's size with their shadow): mostly white-step print and no bigger
  // than its patches can be (review 2026-11-17: not a big plain white thing).
  if (flags.weak && flags.clump && !flags.cut && strongShare < SEG.weakClumpStrong && !whitePieces(c.white, roi, rx0, ry0, rw, rh, w, whiteN, area, expPx))
    return { kind: 'object', outlineImg, outlineMm, areaMm2 };
  const shapeOk = Math.exp(-Math.pow(Math.log(Math.max(0.05, rel)) / 0.35, 2)) * Math.min(1, solidity / 0.8);
  const score = Math.max(0, Math.min(1, (0.4 + 0.6 * Math.min(1, strongShare / 0.6)) * shapeOk * (flags.glare ? 0.7 : 1) * (flags.cut ? 0.5 : 1)));
  // A faint, badly shaped blob the colour of the table (a soft shadow's or reflection's edge).
  const white = rgbToLab(240, 240, 240);
  // White print found by its sharp step all round (SEG.whiteStep) is not such an edge: the step test
  // already ruled out a soft reflection, and a pure-white piece has no strong print to raise its score.
  if (
    flags.weak &&
    score < SEG.minWeakScore &&
    whiteN < SEG.whiteKeepShare * area &&
    Math.hypot(colour.meanLab[0] - white[0], colour.meanLab[1], colour.meanLab[2]) < SEG.tableLikeDeltaE
  )
    return null;

  const piece: FoundPiece = {
    outlineImg,
    outlineMm,
    centreMm: [cx, cy],
    angleDeg: rect.angleDeg,
    areaMm2,
    sizeMm: rect.size,
    meanLab: colour.meanLab,
    hueHist: colour.hueHist,
    bboxImg: [minX, minY, maxX - minX, maxY - minY],
    flags,
    score,
  };
  if (SEG.paleSnap && !flags.clump && !flags.weak && c.field.noise <= SEG.grainyNoise) {
    // Pale stretches onto the cut line (snapPale), at the piece's own scale (tilted photos).
    const tC2 = performance.now();
    const ctr: Vec2 = [(minX + maxX) / 2, (minY + maxY) / 2];
    const t = applyH(geo.imgToTable, ctr);
    const pa = applyH(geo.tableToImg, [t[0] + 0.5, t[1]]);
    const pb = applyH(geo.tableToImg, [t[0] - 0.5, t[1]]);
    const ppm = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
    const snapped = snapPale(c.rgba, outlineImg, ppm);
    c.prof.snap = (c.prof.snap ?? 0) + performance.now() - tC2;
    if (snapped) Object.assign(piece, withOutline(snapped, geo));
  }
  return piece;
}

/** The geometry of a piece recomputed for a new photo outline. */
function withOutline(outlineImg: number[], geo: Geometry): Partial<FoundPiece> {
  const outlineMm: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let k = 0; k < outlineImg.length; k += 2) {
    const q = applyH(geo.imgToTop, [outlineImg[k]!, outlineImg[k + 1]!]);
    outlineMm.push(q[0], q[1]);
    minX = Math.min(minX, outlineImg[k]!);
    maxX = Math.max(maxX, outlineImg[k]!);
    minY = Math.min(minY, outlineImg[k + 1]!);
    maxY = Math.max(maxY, outlineImg[k + 1]!);
  }
  const { area, cx, cy } = polyAreaCentroid(outlineMm);
  const rect = minAreaRect(outlineMm);
  return {
    outlineImg,
    outlineMm,
    centreMm: [cx, cy],
    angleDeg: rect.angleDeg,
    areaMm2: area,
    sizeMm: rect.size,
    bboxImg: [minX, minY, maxX - minX, maxY - minY],
  };
}

/**
 * Pale stretches of an outline moved onto the piece's cut line (FS2). Where the print just inside
 * the outline is about the table's colour (near-white print on the white table), traceOutline has
 * no colour contrast and keeps the coarse small-image mask, so the outline there runs a little
 * inside or outside the true edge. The die cut, the contact shadow and the visible wall still
 * make a thin dark line at the edge: along the outline's normal, within ±paleSnapSearchMm, the
 * outermost clear brightness valley is taken as the edge. Only runs of at least paleSnapMinRun
 * such samples (1 px apart) move, by the median offset of their neighbours.
 *
 * Returns null when nothing moved.
 */
function snapPale(rgba: PixelBuffer, poly: number[], ppm: number): number[] | null {
  const { data, width, height, stride } = rgba;
  const at = (x: number, y: number, out: Float32Array): void => {
    const xc = Math.min(width - 1.001, Math.max(0, x));
    const yc = Math.min(height - 1.001, Math.max(0, y));
    const x0 = Math.floor(xc);
    const y0 = Math.floor(yc);
    const fx = xc - x0;
    const fy = yc - y0;
    const o00 = y0 * stride + x0 * 4;
    const o01 = o00 + stride;
    for (let ch = 0; ch < 3; ch++)
      out[ch] = (data[o00 + ch]! * (1 - fx) + data[o00 + 4 + ch]! * fx) * (1 - fy) + (data[o01 + ch]! * (1 - fx) + data[o01 + 4 + ch]! * fx) * fy;
  };
  // Resample the outline every 1 px.
  const pts: number[] = [];
  {
    const m = poly.length / 2;
    let carry = 0;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ax = poly[2 * i]!;
      const ay = poly[2 * i + 1]!;
      const bx = poly[2 * j]!;
      const by = poly[2 * j + 1]!;
      const L = Math.hypot(bx - ax, by - ay);
      let t = carry;
      while (t < L) {
        pts.push(ax + ((bx - ax) * t) / L, ay + ((by - ay) * t) / L);
        t += 1;
      }
      carry = t - L;
    }
  }
  const n = pts.length / 2;
  if (n < 20) return null;
  const sg = polySigned(pts) > 0 ? 1 : -1;
  const T = SEG.paleSnapSearchMm * ppm;
  const dt = 0.25;
  const K = Math.round(T / dt);
  const off = new Float32Array(n);
  const ok = new Uint8Array(n);
  const nx = new Float32Array(n);
  const ny = new Float32Array(n);
  const L = new Float32Array(2 * K + 1);
  const S = new Float32Array(2 * K + 1);
  const rgb = new Float32Array(3);
  const tmp = new Float32Array(3);
  const cin = new Float32Array(3);
  const cout = new Float32Array(3);
  const innerWin = Math.round((0.8 * ppm) / dt);
  const kStart = Math.max(1, K - Math.round((0.3 * ppm) / dt));
  let paleN = 0;
  for (let i = 0; i < n; i++) {
    const a = (i - 2 + n) % n;
    const b = (i + 2) % n;
    let tx = pts[2 * b]! - pts[2 * a]!;
    let ty = pts[2 * b + 1]! - pts[2 * a + 1]!;
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl;
    ty /= tl;
    // Outward normal: (ty, −tx) for a clockwise-on-screen (positive) polygon.
    const ux = sg > 0 ? ty : -ty;
    const uy = sg > 0 ? -tx : tx;
    nx[i] = ux;
    ny[i] = uy;
    const px = pts[2 * i]!;
    const py = pts[2 * i + 1]!;
    // Mean colour at offset t along the normal, over 3 samples along the outline.
    const avg = (t: number, out: Float32Array) => {
      out[0] = out[1] = out[2] = 0;
      for (let s = -1; s <= 1; s++) {
        at(px + t * ux + s * tx, py + t * uy + s * ty, rgb);
        out[0] += rgb[0]! / 3;
        out[1] += rgb[1]! / 3;
        out[2] += rgb[2]! / 3;
      }
    };
    // Outside probe: beyond the search range (the table). Inside probe: just inside the outline.
    cout.fill(0);
    for (const t of [T + 0.6 * ppm, T + 1.2 * ppm]) {
      avg(t, tmp);
      for (let ch = 0; ch < 3; ch++) cout[ch]! += tmp[ch]! / 2;
    }
    cin.fill(0);
    for (const t of [-0.5 * ppm, -0.8 * ppm]) {
      avg(t, tmp);
      for (let ch = 0; ch < 3; ch++) cin[ch]! += tmp[ch]! / 2;
    }
    if (Math.hypot(cin[0]! - cout[0]!, cin[1]! - cout[1]!, cin[2]! - cout[2]!) > SEG.paleSnapDist) continue;
    paleN++;
    for (let k = -K; k <= K; k++) {
      avg(k * dt, tmp);
      L[k + K] = (tmp[0]! + 2 * tmp[1]! + tmp[2]!) / 4;
    }
    for (let k = 0; k <= 2 * K; k++) S[k] = (L[Math.max(0, k - 1)]! + 2 * L[k]! + L[Math.min(2 * K, k + 1)]!) / 4;
    const lout = (cout[0]! + 2 * cout[1]! + cout[2]!) / 4;
    // Outermost valley deep enough below both sides (scanning outward; a later one wins unless
    // much shallower than the deepest so far).
    let best = -1;
    let bestDepth = 0;
    for (let k = kStart; k < 2 * K; k++) {
      if (!(S[k]! <= S[k - 1]! && S[k]! <= S[k + 1]!)) continue;
      let inMax = 0;
      for (let q = Math.max(0, k - innerWin); q < k; q++) inMax = Math.max(inMax, S[q]!);
      const depth = Math.min(inMax, lout) - S[k]!;
      if (depth >= SEG.paleSnapMinDepth && depth >= 0.6 * bestDepth) {
        best = k;
        bestDepth = Math.max(bestDepth, depth);
      }
    }
    if (best < 0) continue;
    off[i] = (best - K) * dt;
    ok[i] = 1;
  }
  if (paleN < SEG.paleSnapShare * n) return null;
  // Runs of valid samples (circular) at least paleSnapMinRun long; median-smoothed offsets.
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!ok[i]) continue;
    let run = 1;
    for (let k = 1; k < n && ok[(i + k) % n]; k++) run++;
    for (let k = 1; k < n && ok[(i - k + n) % n]; k++) run++;
    if (run >= SEG.paleSnapMinRun) keep[i] = 1;
  }
  const out: number[] = [];
  let moved = 0;
  const win: number[] = [];
  for (let i = 0; i < n; i++) {
    let d = 0;
    if (keep[i]) {
      win.length = 0;
      for (let k = -3; k <= 3; k++) {
        const j = (i + k + n) % n;
        if (keep[j]) win.push(off[j]!);
      }
      win.sort((p, q) => p - q);
      d = win[win.length >> 1]!;
      moved++;
    }
    out.push(pts[2 * i]! + d * nx[i]!, pts[2 * i + 1]! + d * ny[i]!);
  }
  return moved ? out : null;
}

/** Membership contrast below which the full-resolution refinement falls back to the small mask (8-bit levels). */
const MIN_EDGE_CONTRAST = 14;

/**
 * Traces the top-face outline of one blob at full resolution.
 *
 * Membership: around the edge each pixel is a blend of the piece's local colour P (median-like
 * local average of the blob's inner part) and the local background B (table or shadow, averaged
 * just outside); m = (I − B)·(P − B) / |P − B|² and the edge is at m = ½, which is unbiased
 * whatever the contrast (a fixed classifier threshold puts low-contrast edges inside the piece).
 * Where P and B are too alike (pale piece on white) the small-image mask decides. The wall band
 * is then removed by erosion along the parallax direction d (photo px), and the outer contour is
 * traced on a 2× upsampled membership map when the photo has fewer than 7 px/mm.
 */
function traceOutline(
  cv: Cv,
  sc: CvScope,
  c: BlobCtx,
  roi: Uint8Array,
  rx0: number,
  ry0: number,
  rw: number,
  rh: number,
  d: Vec2,
  texture: boolean,
): { outlineImg: number[]; solidity: number; edgeSharp: number } | null {
  const { rgba, factor: f, W, H } = c;
  const ppm = c.sppm * f;
  const useTexture = texture && c.field.noise <= SEG.grainyNoise && ppm >= SEG.textureMinPpm;
  const mg = useTexture ? Math.round(SEG.textureMarginMm * ppm) : 0;
  const X0 = Math.max(0, Math.ceil(rx0 * f - 0.5) - mg);
  const Y0 = Math.max(0, Math.ceil(ry0 * f - 0.5) - mg);
  const X1 = Math.min(W - 1, Math.floor((rx0 + rw) * f - 0.5) + mg);
  const Y1 = Math.min(H - 1, Math.floor((ry0 + rh) * f - 0.5) + mg);
  const fw = X1 - X0 + 1;
  const fh = Y1 - Y0 + 1;
  if (fw < 4 || fh < 4) return null;
  const n = fw * fh;

  let tq = performance.now();
  const lapO = (k: string) => {
    const now = performance.now();
    c.prof[`o.${k}`] = (c.prof[`o.${k}`] ?? 0) + now - tq;
    tq = now;
  };
  // Small mask → full-res ROI (smooth), inner and outer zones.
  const small = toMat(cv, sc, roi, rw, rh);
  const detM = sc.keep(new cv.Mat());
  const A = sc.keep(cv.matFromArray(2, 3, cv.CV_64F, [1 / f, 0, (X0 + 0.5) / f - 0.5 - rx0, 0, 1 / f, (Y0 + 0.5) / f - 0.5 - ry0]));
  cv.warpAffine(small, detM, A, new cv.Size(fw, fh), cv.INTER_LINEAR | cv.WARP_INVERSE_MAP, cv.BORDER_CONSTANT, new cv.Scalar(0));
  const bin = sc.keep(new cv.Mat());
  cv.threshold(detM, bin, 127, 255, cv.THRESH_BINARY);
  const r = Math.max(1, Math.round(SEG.refineBandMm * ppm));
  const ker = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
  const innerM = sc.keep(new cv.Mat());
  cv.erode(bin, innerM, ker);
  const outerM = sc.keep(new cv.Mat());
  cv.dilate(bin, outerM, ker);
  const inner: Uint8Array = innerM.data.slice();
  const outerD: Uint8Array = outerM.data.slice();
  const dm: Uint8Array = detM.data.slice();

  // Colours (lightly denoised) and the masked local averages. All Mats are allocated first:
  // typed-array views into WebAssembly memory go stale when an allocation grows the heap.
  const rgbM = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC3));
  const pIn = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC3));
  const wIn = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC1));
  const pOut = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC3));
  const wOut = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC1));
  const mem = sc.keep(new cv.Mat(fh, fw, cv.CV_8UC1));
  const fr: Float32Array = rgbM.data32F;
  const src = rgba.data;
  for (let y = 0; y < fh; y++) {
    let q = (Y0 + y) * rgba.stride + X0 * 4;
    let o = y * fw * 3;
    for (let x = 0; x < fw; x++, q += 4, o += 3) {
      fr[o] = src[q]!;
      fr[o + 1] = src[q + 1]!;
      fr[o + 2] = src[q + 2]!;
    }
  }
  cv.GaussianBlur(rgbM, rgbM, new cv.Size(0, 0), 0.7, 0.7, cv.BORDER_REPLICATE);
  const I0: Float32Array = rgbM.data32F;
  const pi: Float32Array = pIn.data32F;
  const wi: Float32Array = wIn.data32F;
  const po: Float32Array = pOut.data32F;
  const wo: Float32Array = wOut.data32F;
  for (let p = 0; p < n; p++) {
    const a = inner[p] ? 1 : 0;
    const b = outerD[p] ? 0 : 1;
    wi[p] = a;
    wo[p] = b;
    for (let ch = 0; ch < 3; ch++) {
      pi[p * 3 + ch] = I0[p * 3 + ch]! * a;
      po[p * 3 + ch] = I0[p * 3 + ch]! * b;
    }
  }
  lapO('prep');
  const sig = SEG.refineSigmaMm * ppm;
  for (const m of [pIn, wIn, pOut, wOut]) cv.GaussianBlur(m, m, new cv.Size(0, 0), sig, sig, cv.BORDER_CONSTANT);
  lapO('blur');
  const I: Float32Array = rgbM.data32F;
  const P: Float32Array = pIn.data32F;
  const WI: Float32Array = wIn.data32F;
  const B: Float32Array = pOut.data32F;
  const WO: Float32Array = wOut.data32F;
  const md: Uint8Array = mem.data;
  const k2 = MIN_EDGE_CONTRAST * MIN_EDGE_CONTRAST;
  // Where colour decides the edge (texture doesn't override it there).
  const decided = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    if (inner[p]) {
      md[p] = 255;
      continue;
    }
    if (!outerD[p]) {
      md[p] = 0;
      continue;
    }
    const a = WI[p]!;
    const b = WO[p]!;
    let m = dm[p]! / 255;
    if (a > 0.01 && b > 0.01) {
      const pr = P[p * 3]! / a;
      const pg = P[p * 3 + 1]! / a;
      const pb = P[p * 3 + 2]! / a;
      const br = B[p * 3]! / b;
      const bg = B[p * 3 + 1]! / b;
      const bb = B[p * 3 + 2]! / b;
      const dr = pr - br;
      const dg = pg - bg;
      const db = pb - bb;
      const dd = dr * dr + dg * dg + db * db;
      if (dd >= k2) {
        m = ((I[p * 3]! - br) * dr + (I[p * 3 + 1]! - bg) * dg + (I[p * 3 + 2]! - bb) * db) / dd;
        decided[p] = 1;
      }
    }
    md[p] = Math.max(0, Math.min(255, Math.round(m * 255)));
  }
  // Edge sharpness: how fast membership changes across the edge, per mm (a die-cut edge is
  // sharp; the soft edge of a person's or the phone's shadow is not).
  const grads: number[] = [];
  for (let y = 1; y < fh - 1; y++)
    for (let x = 1; x < fw - 1; x++) {
      const p = y * fw + x;
      const v = md[p]!;
      if (v < 90 || v > 165) continue;
      const gx = (md[p + 1]! - md[p - 1]!) / 2;
      const gy = (md[p + fw]! - md[p - fw]!) / 2;
      grads.push(Math.hypot(gx, gy));
    }
  grads.sort((a, b) => a - b);
  // No half-way pixels at all = an abrupt edge (inner and outer zones touch): sharp.
  const edgeSharp = grads.length >= 5 ? (grads[grads.length >> 1]! / 255) * ppm : Infinity;

  lapO('member');
  if (useTexture) {
    const tex = textureMask(cv, sc, rgba, X0, Y0, fw, fh, ppm, inner, outerD);
    if (tex) {
      // Allocations above may have moved WebAssembly memory: take the view again.
      const md2: Uint8Array = mem.data;
      for (let p = 0; p < n; p++) if (tex[p] && !decided[p]) md2[p] = 255;
    }
  }

  lapO('texture');
  // Sub-pixel: trace on a 2× upsampled map when pixels are coarse.
  const U = ppm < 7 ? 2 : 1;
  let memU = mem;
  if (U > 1) {
    memU = sc.keep(new cv.Mat());
    cv.resize(mem, memU, new cv.Size(fw * U, fh * U), 0, 0, cv.INTER_LINEAR);
  }
  cv.threshold(memU, memU, SEG.memberLevel * 255, 255, cv.THRESH_BINARY);
  const filled = fillHoles(cv, sc, memU);

  // Remove the wall band: erosion by the segment [0, d].
  const du: Vec2 = [d[0] * U, d[1] * U];
  const dl = Math.hypot(du[0], du[1]);
  let top = filled;
  if (dl > 0.5) {
    const steps = Math.ceil(dl / 1.5);
    // Not filled.clone(): in OpenCV.js that is embind's handle clone, which shares the pixels.
    top = sc.keep(new cv.Mat());
    filled.copyTo(top);
    const shifted = sc.keep(new cv.Mat());
    for (let s = 1; s <= steps; s++) {
      const lam = s / steps;
      const M = sc.keep(cv.matFromArray(2, 3, cv.CV_64F, [1, 0, lam * du[0], 0, 1, lam * du[1]]));
      cv.warpAffine(filled, shifted, M, new cv.Size(filled.cols, filled.rows), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0));
      cv.threshold(shifted, shifted, 127, 255, cv.THRESH_BINARY);
      cv.bitwise_and(top, shifted, top);
    }
  }
  lapO('wall');
  const contours = sc.keep(new cv.MatVector());
  const hier = sc.keep(new cv.Mat());
  cv.findContours(top, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
  let best: Mat = null;
  let bestA = 0;
  const nc: number = contours.size();
  for (let k = 0; k < nc; k++) {
    const ct = sc.keep(contours.get(k));
    const a = cv.contourArea(ct);
    if (a > bestA) {
      bestA = a;
      best = ct;
    }
  }
  if (!best || bestA < 4) return null;
  const approx = sc.keep(new cv.Mat());
  cv.approxPolyDP(best, approx, 0.35 * U, true);
  const hull = sc.keep(new cv.Mat());
  cv.convexHull(best, hull, false, true);
  const solidity = bestA / Math.max(1, cv.contourArea(hull));
  const pts: Int32Array = approx.data32S.slice();
  const outlineImg: number[] = [];
  // Contour points are centres of the outermost inside pixels: push them out by half a pixel
  // along the outline normal so the polygon covers the pixels' area (unbiased area).
  const np = pts.length / 2;
  const signed = polySigned(pts);
  for (let k = 0; k < np; k++) {
    const a = (k + np - 1) % np;
    const b = (k + 1) % np;
    let tx = pts[2 * b]! - pts[2 * a]!;
    let ty = pts[2 * b + 1]! - pts[2 * a + 1]!;
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl;
    ty /= tl;
    // Outward normal: for a clockwise-on-screen (positive signed area) polygon it is (ty, −tx).
    const nx = signed > 0 ? ty : -ty;
    const ny = signed > 0 ? -tx : tx;
    const ux = pts[2 * k]! + 0.5 * nx;
    const uy = pts[2 * k + 1]! + 0.5 * ny;
    outlineImg.push(X0 + (ux + 0.5) / U - 0.5, Y0 + (uy + 0.5) / U - 0.5);
  }
  return { outlineImg, solidity, edgeSharp };
}

/**
 * Textured pixels of one piece (SEG.texture*): local spread of high-passed brightness, compared
 * with the table's (low quartile outside the blob) and the piece's own (median inside it). Returns
 * the textured parts that overlap the blob's inner zone, or null when texture can't tell piece
 * from table here (no fine texture, a grainy or glary patch of table, too little of either).
 */
/** The k-th smallest value (0-based) of `a`, as after sorting it ascending; reorders `a` (quickselect). */
export function kthSmallest(a: Float32Array, k: number): number {
  let lo = 0;
  let hi = a.length - 1;
  while (lo < hi) {
    // Median of three as the pivot.
    const mid = (lo + hi) >> 1;
    const x = a[lo]!;
    const y = a[mid]!;
    const z = a[hi]!;
    const pivot = x < y ? (y < z ? y : x < z ? z : x) : x < z ? x : y < z ? z : y;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i]! < pivot) i++;
      while (a[j]! > pivot) j--;
      if (i <= j) {
        const t = a[i]!;
        a[i] = a[j]!;
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k]!;
  }
  return a[k]!;
}

function textureMask(
  cv: Cv,
  sc: CvScope,
  rgba: PixelBuffer,
  X0: number,
  Y0: number,
  fw: number,
  fh: number,
  ppm: number,
  inner: Uint8Array,
  outerD: Uint8Array,
): Uint8Array | null {
  const n = fw * fh;
  const L = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC1));
  const lo = sc.keep(new cv.Mat());
  const sq = sc.keep(new cv.Mat(fh, fw, cv.CV_32FC1));
  const T = sc.keep(new cv.Mat(fh, fw, cv.CV_8UC1));
  const ro = Math.max(1, Math.round(SEG.textureOpenMm * ppm));
  const ker = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * ro + 1, 2 * ro + 1)));
  const lab = sc.keep(new cv.Mat());
  const lf: Float32Array = L.data32F;
  const src = rgba.data;
  for (let y = 0; y < fh; y++) {
    let q = (Y0 + y) * rgba.stride + X0 * 4;
    for (let x = 0; x < fw; x++, q += 4) lf[y * fw + x] = 0.299 * src[q]! + 0.587 * src[q + 1]! + 0.114 * src[q + 2]!;
  }
  const sh = Math.max(0.7, SEG.textureHpMm * ppm);
  cv.GaussianBlur(L, lo, new cv.Size(0, 0), sh, sh, cv.BORDER_REFLECT);
  cv.subtract(L, lo, L);
  const hp: Float32Array = L.data32F.slice();
  const sw = Math.max(1, SEG.textureWinMm * ppm);
  // Local variance of the high-pass, with |high-pass| capped at `cap` (the piece's dark edge line is
  // far stronger than the print's texture and would otherwise spread around the piece).
  const localVar = (cap: number): Float32Array => {
    const d: Float32Array = sq.data32F;
    for (let p = 0; p < n; p++) {
      const v = Math.max(-cap, Math.min(cap, hp[p]!));
      d[p] = v * v;
    }
    cv.GaussianBlur(sq, sq, new cv.Size(0, 0), sw, sw, cv.BORDER_REFLECT);
    return sq.data32F.slice();
  };
  // The table's lower quartile and the piece's median (quickselect: the same values a full sort
  // gives, in linear time; the sorts took ~90 % of the outline time, M8 part 3).
  let nIn = 0;
  let nOut = 0;
  for (let p = 0; p < n; p++) {
    if (inner[p]) nIn++;
    else if (!outerD[p]) nOut++;
  }
  const inside = new Float32Array(nIn);
  const outside = new Float32Array(nOut);
  const levels = (v: Float32Array): [number, number] | null => {
    if (nIn < 50 || nOut < 50) return null;
    let i = 0;
    let o = 0;
    for (let p = 0; p < n; p++) {
      if (inner[p]) inside[i++] = v[p]!;
      else if (!outerD[p]) outside[o++] = v[p]!;
    }
    return [kthSmallest(outside, Math.floor(nOut * 0.25)), kthSmallest(inside, nIn >> 1)];
  };
  const first = levels(localVar(Infinity));
  if (!first) return null;
  const v = localVar(SEG.textureCap * Math.sqrt(first[1]));
  const lv = levels(v);
  if (!lv) return null;
  const [table, piece] = lv;
  // Variances: compare squared ratios.
  if (piece < SEG.textureRatio ** 2 * table) return null;
  const thr = Math.max(SEG.textureTable ** 2 * table, SEG.textureLevel ** 2 * piece);
  const td: Uint8Array = T.data;
  for (let p = 0; p < n; p++) td[p] = v[p]! > thr ? 255 : 0;
  cv.morphologyEx(T, T, cv.MORPH_OPEN, ker);
  const nl: number = cv.connectedComponents(T, lab, 8, cv.CV_32S);
  const ld: Int32Array = lab.data32S.slice();
  const keep = new Uint8Array(nl);
  for (let p = 0; p < n; p++) if (inner[p] && ld[p]! > 0) keep[ld[p]!] = 1;
  const out = new Uint8Array(n);
  let any = false;
  for (let p = 0; p < n; p++)
    if (keep[ld[p]!] && ld[p]! > 0) {
      out[p] = 1;
      any = true;
    }
  return any ? out : null;
}

function polySigned(pts: ArrayLike<number>): number {
  let a = 0;
  const n = pts.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += pts[2 * i]! * pts[2 * j + 1]! - pts[2 * j]! * pts[2 * i + 1]!;
  }
  return a / 2;
}

function faceColour(c: BlobCtx, roi: Uint8Array, box: [number, number, number, number]): { meanLab: [number, number, number]; hueHist: number[] } {
  const { img, field } = c;
  const { width: w, rgb } = img;
  const [x0, y0, rw, rh] = box;
  const x1 = x0 + rw;
  const y1 = y0 + rh;
  const row = new Float32Array(w * 3);
  let L = 0;
  let A = 0;
  let B = 0;
  let n = 0;
  const hist = new Array<number>(8).fill(0);
  const inside = (x: number, y: number) => x >= x0 && y >= y0 && x < x1 && y < y1 && roi[(y - y0) * rw + (x - x0)] !== 0;
  for (let y = y0; y < y1; y++) {
    fieldRow(field, y, x1, row, x0);
    for (let x = x0; x < x1; x++) {
      if (!inside(x, y)) continue;
      // 1 px inside the edge (avoid the wall band and mixed edge pixels).
      if (!inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1)) continue;
      const k = (y * w + x) * 3;
      // Rounded so rgbToLab uses its lookup table (1/255 is far below print-colour differences).
      const r = Math.min(255, Math.round((rgb[k]! / row[x * 3]!) * 240));
      const g = Math.min(255, Math.round((rgb[k + 1]! / row[x * 3 + 1]!) * 240));
      const b = Math.min(255, Math.round((rgb[k + 2]! / row[x * 3 + 2]!) * 240));
      const l = rgbToLab(r, g, b);
      L += l[0];
      A += l[1];
      B += l[2];
      n++;
      const ch = Math.hypot(l[1], l[2]);
      if (ch > 4) {
        const hue = (Math.atan2(l[2], l[1]) + 2 * Math.PI) % (2 * Math.PI);
        hist[Math.min(7, Math.floor((hue / (2 * Math.PI)) * 8))]! += ch;
      }
    }
  }
  const hs = hist.reduce((a, v) => a + v, 0);
  return {
    meanLab: n ? [L / n, A / n, B / n] : [0, 0, 0],
    hueHist: hs > 0 ? hist.map((v) => v / hs) : hist,
  };
}

// ---- Geometry helpers ------------------------------------------------------------------------------

export function polyAreaCentroid(poly: number[]): { area: number; cx: number; cy: number } {
  let a = 0;
  let cx = 0;
  let cy = 0;
  const n = poly.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const x0 = poly[2 * i]!;
    const y0 = poly[2 * i + 1]!;
    const x1 = poly[2 * j]!;
    const y1 = poly[2 * j + 1]!;
    const cr = x0 * y1 - x1 * y0;
    a += cr;
    cx += (x0 + x1) * cr;
    cy += (y0 + y1) * cr;
  }
  if (Math.abs(a) < 1e-12) return { area: 0, cx: poly[0] ?? 0, cy: poly[1] ?? 0 };
  return { area: Math.abs(a / 2), cx: cx / (3 * a), cy: cy / (3 * a) };
}

/** Minimum-area rectangle of a polygon (rotating calipers over its convex hull). */
export function minAreaRect(poly: number[]): { angleDeg: number; size: Vec2 } {
  const pts: Vec2[] = [];
  for (let i = 0; i < poly.length; i += 2) pts.push([poly[i]!, poly[i + 1]!]);
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Vec2, a: Vec2, b: Vec2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec2[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  let best = { area: Infinity, angle: 0, a: 0, b: 0 };
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i]!;
    const q = hull[(i + 1) % hull.length]!;
    const ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const r of hull) {
      const u = r[0] * c + r[1] * s;
      const v = -r[0] * s + r[1] * c;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (area < best.area) best = { area, angle: ang, a: u1 - u0, b: v1 - v0 };
  }
  // Normalise to −45…45° (swap the sides when turning by 90°).
  let deg = (best.angle * 180) / Math.PI;
  let a = best.a;
  let b = best.b;
  while (deg >= 45) {
    deg -= 90;
    [a, b] = [b, a];
  }
  while (deg < -45) {
    deg += 90;
    [a, b] = [b, a];
  }
  return { angleDeg: deg, size: [a, b] };
}

// ---- Glare: fill in from a second photo ----------------------------------------------------------

/** One photo's finder result with its table → image mapping. */
export interface PhotoPieces {
  result: FindResult;
  tableToImg: Mat3;
}

export type MergedPiece = FoundPiece & { /** 0 = first photo, 1 = second photo. */ source: 0 | 1 };

/**
 * Merges two photos of the same pieces taken from slightly different angles (RESEARCH §6: glare
 * spots move with the camera, pieces don't). Matching is in TABLE coordinates (the markers align
 * the photos), by piece centre:
 *  - a piece flagged `glare` in photo A is replaced by its partner from photo B when B saw it
 *    without glare;
 *  - a piece B found inside A's glare mask that A didn't find at all is added.
 * Everything else comes from A. Outlines stay in the pixels of their own photo (`source`).
 */
export function mergeGlare(a: PhotoPieces, b: PhotoPieces, opts: { matchMm?: number } = {}): MergedPiece[] {
  const r = opts.matchMm ?? 4;
  const used = new Set<number>();
  const nearest = (p: FoundPiece): number => {
    let best = -1;
    let bd = r;
    b.result.pieces.forEach((q, j) => {
      if (used.has(j)) return;
      const d = Math.hypot(q.centreMm[0] - p.centreMm[0], q.centreMm[1] - p.centreMm[1]);
      if (d < bd) {
        bd = d;
        best = j;
      }
    });
    return best;
  };
  const out: MergedPiece[] = [];
  for (const p of a.result.pieces) {
    const j = nearest(p);
    if (j >= 0) used.add(j);
    const q = j >= 0 ? b.result.pieces[j]! : null;
    if (p.flags.glare && q && !q.flags.glare && !q.flags.cut) out.push({ ...q, source: 1 });
    else out.push({ ...p, source: 0 });
  }
  const mask = a.result.glareMaskImg;
  if (mask) {
    b.result.pieces.forEach((q, j) => {
      if (used.has(j) || q.flags.glare || q.flags.cut) return;
      const c = applyH(a.tableToImg, q.centreMm);
      const x = Math.round((c[0] + 0.5) / mask.factor - 0.5);
      const y = Math.round((c[1] + 0.5) / mask.factor - 0.5);
      // Inside A's glare, or within ~3 mm of it (A's piece there may have been lost entirely).
      const c1 = applyH(a.tableToImg, [q.centreMm[0] + 1, q.centreMm[1]]);
      const rad = Math.ceil((3 * Math.hypot(c1[0] - c[0], c1[1] - c[1])) / mask.factor);
      let hit = false;
      for (let dy = -rad; dy <= rad && !hit; dy++)
        for (let dx = -rad; dx <= rad; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < mask.width && yy < mask.height && mask.data[yy * mask.width + xx]) {
            hit = true;
            break;
          }
        }
      if (hit) out.push({ ...q, source: 1 });
    });
  }
  return out;
}

// ---- Scale without markers -------------------------------------------------------------------------

/** Ravensburger 1000 cell pitch: √(17.8 × 19.4) mm (a piece's area ≈ its cell's). */
export const DEFAULT_PITCH_MM = 18.6;
/** Measured blob area ÷ true top-face area at the pre-pass scale (walls, halo, mask rounding; tuned on val sets). */
export const SCALE_AREA_BIAS = 1.045;

/**
 * Photo px per mm WITHOUT markers, from the pieces themselves: a cheap pre-pass on a ~1400 px
 * copy finds the blobs and takes the median single-piece area; a piece's area ≈ one cell
 * (pitchMm²). Iterates twice (the blob gates depend on the scale). The phone is held flat, so one
 * number for the whole photo is enough (tilt ≤ 5–8° → ≤ 1–2 % across the view).
 * Returns null when fewer than 5 piece-like blobs are seen.
 */
export function estimatePxPerMm(
  cv: Cv,
  rgba: PixelBuffer,
  opts: { pitchMm?: number; zoom?: number; table?: TableModel | null } = {},
): { pxPerMm: number; nPieces: number } | null {
  // First guess: a hand-held overview at 1× (~4 px/mm at 12 MP), close-ups at 2×.
  const base = ((opts.zoom ?? 1) >= 2 ? 9 : 4) * (Math.max(rgba.width, rgba.height) / 4032);
  // One ~1000 px copy for every guess below (the shrink is the same whatever the guess, and each
  // one cost 100–150 ms on a 12 MP photo, review 2026-11-10).
  const factor = Math.max(1, Math.max(rgba.width, rgba.height) / SEG.scaleWidth);
  const img = shrinkRgb(rgba, factor);
  const first = estimateFrom(cv, img, opts, base);
  if (first && first.nPieces >= SCALE_RETRY_BELOW) return first;
  // Few or no piece-sized blobs: the phone may be much closer than usual (owner's photo 2026-11-08,
  // held ~3× closer: every piece was 9× the expected area and none counted). Start again from
  // closer guesses and keep the one that finds the most pieces.
  let best = first;
  for (const k of SCALE_RETRY_STARTS) {
    const r = estimateFrom(cv, img, opts, base * k);
    if (r && (!best || r.nPieces > best.nPieces)) best = r;
  }
  return best;
}

/** Below this many piece-sized blobs at the usual first guess, closer guesses are tried too. */
const SCALE_RETRY_BELOW = 8;
/** Closer starting guesses (× the usual one); each covers about ×0.4–×2.4 of itself. */
const SCALE_RETRY_STARTS = [2.4, 5.5];

/** One guess's search on the shrunk photo `img` (read only, shared by all guesses). */
function estimateFrom(
  cv: Cv,
  img: SmallRgb,
  opts: { pitchMm?: number; zoom?: number; table?: TableModel | null },
  start: number,
): { pxPerMm: number; nPieces: number } | null {
  return cvGuard(cv, () => {
    const pitch = opts.pitchMm ?? DEFAULT_PITCH_MM;
    const factor = img.factor;
    const { width: w, height: h } = img;
    const none = new Uint8Array(w * h);
    let ppm = start;
    let result: { pxPerMm: number; nPieces: number } | null = null;
    for (let iter = 0; iter < 4; iter++) {
      const sppm = ppm / factor;
      const field = estimateField(img, { pxPerMm: sppm, ignore: none, chromaPrior: opts.table ? tableChroma(opts.table) : null });
      const alpha = new Float32Array(w * h);
      const marks = new Uint8Array(w * h);
      const { cls, onTable } = classifyOnTable(cv, img, field, none, sppm, alpha, PIECE_FACE_SHARE * pitch * pitch * sppm * sppm, marks);
      const shadow = SEG.shadowRuns ? explainShadows(cls, w, h, sppm, none) : null;
      const expPx = pitch * pitch * sppm * sppm;
      const off = new Uint8Array(w * h);
      if (onTable) for (let p = 0; p < w * h; p++) off[p] = onTable[p] ? 0 : 1;
      const mask = buildMask(cv, cls, off, w, h, expPx, sppm, shadow?.explained ?? null, field.noise > SEG.grainyNoise, marks);
      // Single-piece-like blobs only: not cut by the edge, piece-like solidity and squareness (not
      // clumps, assembled areas or objects), then the MODE of their log-area.
      const areas = withScope((sc) => {
        const m = toMat(cv, sc, mask, w, h);
        const contours = sc.keep(new cv.MatVector());
        const hier = sc.keep(new cv.Mat());
        cv.findContours(m, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        const out: number[] = [];
        const n: number = contours.size();
        for (let k = 0; k < n; k++) {
          const ct = sc.keep(contours.get(k));
          const a = cv.contourArea(ct);
          if (a < 0.15 * expPx || a > 6 * expPx) continue;
          const r = cv.boundingRect(ct);
          if (r.x <= 0 || r.y <= 0 || r.x + r.width >= w || r.y + r.height >= h) continue;
          const hull = sc.keep(new cv.Mat());
          cv.convexHull(ct, hull, false, true);
          const sol = a / Math.max(1, cv.contourArea(hull));
          const rr = cv.minAreaRect(ct);
          const asp = Math.max(rr.size.width, rr.size.height) / Math.max(1e-6, Math.min(rr.size.width, rr.size.height));
          if (sol < SEG.scaleSolidity[0] || sol > SEG.scaleSolidity[1] || asp > SEG.scaleAspect) continue;
          out.push(a);
        }
        return out;
      });
      if (areas.length < 5) return result;
      // Mode of log(area) (0.04 bins, smoothed), then the median of blobs within ±20 % of it.
      const logs = areas.map((a) => Math.log(a));
      const lo = Math.min(...logs);
      const nb = Math.ceil((Math.max(...logs) - lo) / 0.04) + 1;
      const hist = new Float64Array(nb);
      // Weighted by area: on a grainy box lid, fragments and specks are many but small; the pieces
      // cover far more of the photo.
      for (const v of logs) hist[Math.floor((v - lo) / 0.04)]! += Math.exp(v - lo);
      let peak = 0;
      let peakN = -1;
      for (let i = 0; i < nb; i++) {
        let v = 0;
        for (let d = -3; d <= 3; d++) if (i + d >= 0 && i + d < nb) v += hist[i + d]! * (4 - Math.abs(d));
        if (v > peakN) {
          peakN = v;
          peak = i;
        }
      }
      const mode = lo + (peak + 0.5) * 0.04;
      const cand = areas.filter((a) => Math.abs(Math.log(a) - mode) < 0.2).sort((x, y) => x - y);
      if (cand.length < 3) return result;
      const med = cand[cand.length >> 1]!;
      const next = (Math.sqrt(med / SCALE_AREA_BIAS) / pitch) * factor;
      const change = Math.abs(next / ppm - 1);
      if (cand.length < 5) {
        // Too few to trust, but far from this guess (the phone much closer or farther than usual,
        // so most pieces were cut up or merged at this scale): look again there.
        if (change < 0.3) return result;
        ppm = next;
        continue;
      }
      result = { pxPerMm: next, nPieces: cand.length };
      ppm = next;
      if (change < 0.03) break;
    }
    return result;
  });
}
