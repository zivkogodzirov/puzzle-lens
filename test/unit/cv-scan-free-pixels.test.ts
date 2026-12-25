/**
 * The reader worker's marker-free scan after decoding (src/cv/scanFreePixels.ts): when it scans a
 * photo again (without a stale scale hint, at the other zoom), the finished-puzzle check before
 * those retries, and the count of loose pieces beside a finished puzzle (2026-11-10), found again
 * at the puzzle's own scale when the scan settled far from it; and when a finished puzzle is looked for
 * by its seams (M10 part 11). The scan itself (scanMarkerless), that one detection (findPiecesAt), the
 * seam reading, the net of seams and what lies on a puzzle are mocked here, so only these decisions are
 * tested; cv-real-scan-hint.test.ts and cv-real-nearly-finished.test.ts run them on the owner's photos.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssembledGrid } from '../../src/cv/assembledGrid';
import type { Cv } from '../../src/cv/loadCv';
import type { FoundPiece, FoundRegion, KnownPuzzle } from '../../src/cv/pieceFinder';
import type { ScanMarkerlessOptions, ScanMarkerlessResult } from '../../src/cv/scanMarkerless';
import type { TableModel } from '../../src/project/types';
import { cutPiece } from '../helpers/drawnTable';

type FindAt = { pxPerMm: number; zoom: number; table: TableModel | null; pieceAreaMm2: number; puzzle?: KnownPuzzle };
type Corners = Array<[number, number]>;
const mocks = vi.hoisted(() => ({
  scan: [] as Array<(o: ScanMarkerlessOptions) => ScanMarkerlessResult>,
  calls: [] as ScanMarkerlessOptions[],
  grid: null as ((outline: number[]) => AssembledGrid | null) | null,
  /** One detection at a given scale (findPiecesAt): what it was asked, and the pieces it finds. */
  findAt: [] as FindAt[],
  foundAt: [] as FoundPiece[],
  /** The corners that the net of seams gives, how often it was asked, and the count that fits the seams there. */
  net: null as Corners | null,
  netAsked: 0,
  count: { nX: 36, nY: 28 },
  /** What an outline on the puzzle is, by its first number, and whether something lies in the holes for sure. */
  on: (_x: number): 'in a hole' | 'on the print' | null => 'on the print',
  filled: false,
  /** By columns × rows: how many lines between two pieces go on beyond the top, right, bottom and left side. */
  beyond: {} as Record<string, [number, number, number, number]>,
}));
vi.mock('../../src/cv/scanMarkerless', async (orig) => ({
  ...(await orig<typeof import('../../src/cv/scanMarkerless')>()),
  scanMarkerless: (_cv: unknown, _rgba: unknown, o: ScanMarkerlessOptions) => {
    mocks.calls.push(o);
    const next = mocks.scan.shift();
    if (!next) throw new Error('unexpected scan');
    return next(o);
  },
  findPiecesAt: (_cv: unknown, _rgba: unknown, o: FindAt) => {
    mocks.findAt.push(o);
    return { frame: null, res: { pieces: mocks.foundAt, regions: [], timings: {} } };
  },
}));
vi.mock('../../src/cv/assembledGrid', async (orig) => ({
  ...(await orig<typeof import('../../src/cv/assembledGrid')>()),
  puzzleQuad: (_cv: unknown, _rgba: unknown, o: number[]) => [0, 2, 4, 6].map((i) => [o[i]!, o[i + 1]!]),
  readAssembledGrid: (_cv: unknown, _rgba: unknown, q: Corners) => mocks.grid?.(q.flat()) ?? null,
  alignToSeams: (_cv: unknown, _rgba: unknown, corners: Corners) => ({ corners, ...mocks.count }),
}));
vi.mock('../../src/cv/puzzleNet', () => ({
  puzzleByNet: () => {
    mocks.netAsked++;
    return mocks.net;
  },
}));
vi.mock('../../src/cv/onPuzzle', () => ({
  linesBeyond: (_rgba: unknown, { cols, rows }: { cols: number; rows: number }) => mocks.beyond[`${cols}x${rows}`] ?? [0, 0, 0, 0],
  onPuzzle: () => ({ loose: (o: number[]) => mocks.on(o[0]!), places: () => PLACES, filled: () => mocks.filled }),
}));
/** Where something may lie on the puzzle. */
const PLACES = [
  [
    [1000, 1000],
    [1100, 1000],
    [1100, 1100],
    [1000, 1100],
  ],
];

const { gridPxPerMm, loosePiecesBeside, piecesOnPuzzle, scanFreePixels } = await import('../../src/cv/scanFreePixels');

const W = 4032;
const H = 3024;
const cv = {} as Cv;
const rgba = { data: new Uint8Array(0), width: W, height: H, stride: W * 4 };

function square(cx: number, cy: number, side: number): number[] {
  const h = side / 2;
  return [cx - h, cy - h, cx + h, cy - h, cx + h, cy + h, cx - h, cy + h];
}
/** A piece's outline, knobs and all, as big as a square of this side, its middle at a place. */
const CUT = cutPiece(11, [0, 0], 0, [0, 0, 0]).o;
const CUT_AREA = Math.abs(CUT.reduce((n, v, i) => (i % 2 ? n : n + v * CUT[(i + 3) % CUT.length]! - CUT[(i + 2) % CUT.length]! * CUT[i + 1]!), 0)) / 2;
const knobbed = (cx: number, cy: number, side: number): number[] => CUT.map((v, i) => (i % 2 ? cy : cx) + (v * side) / Math.sqrt(CUT_AREA));

function piece(flags: FoundPiece['flags'] = {}, at: [number, number] = [500, 500], side = 80): FoundPiece {
  const outlineImg = knobbed(at[0], at[1], side);
  return {
    outlineImg,
    outlineMm: outlineImg,
    centreMm: at,
    angleDeg: 0,
    areaMm2: side * side,
    sizeMm: [side, side],
    meanLab: [50, 0, 0],
    hueHist: [0, 0, 0, 0, 0, 0, 0, 0],
    bboxImg: [at[0] - side / 2, at[1] - side / 2, side, side],
    flags,
    score: 1,
  };
}
function result(o: {
  clean?: number;
  clumps?: number;
  registered?: boolean;
  regions?: FoundRegion[];
  tag?: string;
  pxPerMm?: number;
  unplacedPxPerMm?: number;
}): ScanMarkerlessResult {
  const pieces = [...Array.from({ length: o.clean ?? 0 }, () => piece()), ...Array.from({ length: o.clumps ?? 0 }, () => piece({ clump: true }))];
  const registered = o.registered ?? true;
  return {
    pieces: registered ? pieces : [],
    regions: o.regions ?? [],
    photoToCatalog: null,
    imgToCatalog: null,
    registered,
    isNewFrame: false,
    pxPerMm: registered ? (o.pxPerMm ?? 4) : null,
    inliers: 0,
    rmsMm: 0,
    confidence: 0,
    timings: { [`tag.${o.tag ?? ''}`]: 1 },
    // Not placed: the pieces found at its scale are kept aside, as scanMarkerless does.
    ...(registered ? {} : { unplaced: pieces, ...(o.unplacedPxPerMm ? { unplacedPxPerMm: o.unplacedPxPerMm } : {}) }),
  };
}
/** The finished puzzle's assembled region: most of the photo. */
const PUZZLE: FoundRegion = { kind: 'assembled', outlineImg: [100, 100, 3900, 100, 3900, 2900, 100, 2900], outlineMm: [], areaMm2: 0 };
const GRID: AssembledGrid = {
  cornersPx: [
    [100, 100],
    [3900, 100],
    [3900, 2900],
    [100, 2900],
  ],
  aspect: 1,
  colsExact: 36,
  rowsExact: 28,
  cols: 36,
  rows: 28,
  seamStrength: 0.6,
  gaps: [],
  gapsPx: [],
  gapSides: [],
  gapRims: [],
  sameLight: 0,
  unsure: 0,
  unsurePx: [],
};
const ROW = {
  id: 'a',
  table: { x: 0, y: 0 },
  areaMm2: 270,
  sizeMm: [18, 19] as [number, number],
  colour: { meanLab: [50, 0, 0] as [number, number, number], hueHist: [0, 0, 0, 0, 0, 0, 0, 0] },
};
const base = { catalog: [], pitchMm: 18.6, zoom: 1, kind: 'overview' as const, table: null, pieceCount: 1000, grid: { cols: 36, rows: 28 } };
/** A hint 2.6 × the nominal 4 px/mm, e.g. from a close-up taken much lower. */
const stale = { pxPerMm: 10.5, maxSide: W };
const tags = (r: ScanMarkerlessResult) => Object.keys(r.timings).filter((k) => k.startsWith('tag.'));

beforeEach(() => {
  mocks.scan = [];
  mocks.calls = [];
  mocks.grid = null;
  mocks.findAt = [];
  mocks.foundAt = [];
  mocks.net = null;
  mocks.netAsked = 0;
  mocks.count = { nX: 36, nY: 28 };
  mocks.on = () => 'on the print';
  mocks.filled = false;
  mocks.beyond = {};
});

describe('a photo of pieces found by their rims alone (M10 part 12: white pieces in a box lid, the phone held closer)', () => {
  /** So many, as big as each other but for some. */
  const rims = (n: number, odd: number, tag: string) => (): ScanMarkerlessResult => ({
    ...result({ tag }),
    pieces: Array.from({ length: n + odd }, (_, i): FoundPiece => ({
      ...piece({}, [500, 500], i < n ? 80 + (i % 5) : 20 + 9 * (i - n)),
      byRim: true,
      rimOnly: true,
    })),
  });

  it('is read at the other zoom’s scale when there are many of one size', () => {
    mocks.scan = [() => result({ clean: 0, clumps: 3, tag: 'far' }), rims(15, 1, 'close')];
    const { r } = scanFreePixels(cv, rgba, base);
    expect(mocks.calls.map((o) => o.zoom)).toEqual([1, 2]);
    expect(tags(r)).toEqual(['tag.close']);
    // …and then not once more.
    mocks.scan = [rims(15, 1, 'close')];
    mocks.calls = [];
    expect(tags(scanFreePixels(cv, rgba, { ...base, scaleHint: stale }).r)).toEqual(['tag.close']);
    expect(mocks.calls).toHaveLength(1);
  });

  it('…and of two guesses the one whose outlines read as pieces: at the wrong scale there are only bits', () => {
    const bits = (): ScanMarkerlessResult => ({
      ...result({ tag: 'far' }),
      guessed: true,
      pieces: Array.from({ length: 9 }, (_, i): FoundPiece => {
        const outlineImg = [500, 500, 520 + 9 * i, 505, 512, 530 + 4 * i];
        return { ...piece(), outlineImg, outlineMm: outlineImg, areaMm2: 40 + 30 * i };
      }),
    });
    mocks.scan = [bits, () => ({ ...rims(15, 0, 'close')(), guessed: true })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.close']);
    // The photo's own scale missed two that lay in a shadow, the other one didn't. (As many of them: the first one stays.)
    mocks.scan = [() => ({ ...rims(13, 0, 'far')(), guessed: true }), () => ({ ...rims(15, 0, 'close')(), guessed: true })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.close']);
    mocks.scan = [() => ({ ...rims(13, 0, 'far')(), guessed: true }), () => ({ ...rims(13, 0, 'close')(), guessed: true })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.far']);
  });

  it('a scale measured from bits, none of which reads as a piece: the other zoom is tried, and taken when its outlines do', () => {
    const outlineImg = [500, 500, 520, 505, 512, 530];
    const bits = (): ScanMarkerlessResult => ({
      ...result({ tag: 'bits' }),
      pieces: Array.from({ length: 19 }, (_, i): FoundPiece => ({ ...piece(), outlineImg, outlineMm: outlineImg, areaMm2: 200 + i })),
    });
    mocks.scan = [bits, () => ({ ...rims(13, 0, 'close')(), guessed: true })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.close']);
    mocks.scan = [bits, () => ({ ...rims(4, 0, 'close')(), guessed: true })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.bits']);
  });

  it('not when they are few, or of all sizes, as bits of bigger things are', () => {
    for (const other of [rims(7, 0, 'close'), rims(8, 6, 'close')]) {
      mocks.scan = [() => result({ clean: 2, tag: 'far' }), other];
      expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.far']);
    }
  });
});

describe('scanning again without a stale scale hint', () => {
  it('a hinted scan with too few single pieces is scanned again from the nominal scale, and the better one kept', () => {
    mocks.scan = [() => result({ clean: 1, clumps: 5, tag: 'hinted' }), () => result({ clean: 27, tag: 'plain' })];
    const { r, finished } = scanFreePixels(cv, rgba, { ...base, scaleHint: stale });
    expect(mocks.calls.map((o) => o.ppmHint ?? null)).toEqual([10.5, null]);
    expect(mocks.calls[1]!.zoom).toBe(1);
    // Same photo, pitch, zoom and table: the second scan reuses the first one's scale pre-pass.
    expect(mocks.calls[1]!.prePass).toBeDefined();
    expect(mocks.calls[1]!.prePass).toBe(mocks.calls[0]!.prePass);
    expect(tags(r)).toEqual(['tag.plain']);
    expect(r.timings.retriedNoHint).toBe(1);
    expect(finished).toBeNull();
  });

  it('a hinted photo that is not placed, with too few clean pieces at its scale, is scanned again', () => {
    mocks.scan = [() => result({ registered: false, clean: 2, clumps: 6, tag: 'hinted' }), () => result({ clean: 12, tag: 'plain' })];
    const { r } = scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: { pxPerMm: 3.34, maxSide: W } });
    expect(mocks.calls.map((o) => [o.ppmHint ?? null, o.zoom])).toEqual([
      [3.34, 1],
      [null, 1],
    ]);
    expect(r.registered).toBe(true);
    expect(tags(r)).toEqual(['tag.plain']);
    expect(r.timings.retriedNoHint).toBe(1);
  });

  it('pieces found by their edges alone do not count as clean (M10 part 4: at a wrong scale there are some too)', () => {
    const byEdges = () => {
      const r = result({ clean: 4, clumps: 5, tag: 'hinted' });
      return { ...r, pieces: [...r.pieces, ...Array.from({ length: 6 }, () => ({ ...piece(), byEdge: true }))] };
    };
    mocks.scan = [byEdges, () => result({ clean: 27, tag: 'plain' })];
    const { r } = scanFreePixels(cv, rgba, { ...base, scaleHint: stale });
    expect(mocks.calls).toHaveLength(2);
    expect(tags(r)).toEqual(['tag.plain']);
  });

  /** Clean pieces that the first looks found, and others found by their rims only (M10 part 9). */
  const byRims =
    (clean: number, rims: number, tag: string, guessed = false) =>
    (): ScanMarkerlessResult => {
      const r = result({ clean, tag });
      return { ...r, guessed, pieces: [...r.pieces, ...Array.from({ length: rims }, (): FoundPiece => ({ ...piece(), byRim: true, rimOnly: true }))] };
    };

  it('nor do those found by their rims alone (M10 part 9)', () => {
    mocks.scan = [byRims(1, 5, 'hinted'), () => result({ clean: 27, tag: 'plain' })];
    const { r } = scanFreePixels(cv, rgba, { ...base, scaleHint: stale });
    expect(mocks.calls.map((o) => o.ppmHint ?? null)).toEqual([10.5, null]);
    expect(tags(r)).toEqual(['tag.plain']);
  });

  it('a photo of a heap or a full lid, its pieces found by their rims: the other zoom is tried when they are few, and taken only with more pieces', () => {
    mocks.scan = [byRims(2, 5, 'lid'), () => result({ clean: 6, tag: 'other' })];
    const kept = scanFreePixels(cv, rgba, base).r;
    expect(mocks.calls.map((o) => o.zoom)).toEqual([1, 2]);
    expect(tags(kept)).toEqual(['tag.lid']);
    expect(kept.timings.retriedOtherZoom).toBeUndefined();
    // Many of one size are proof enough (M10 part 12).
    mocks.scan = [byRims(2, 20, 'lid')];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.lid']);
    mocks.scan = [byRims(2, 3, 'lid'), () => result({ clean: 7, tag: 'other' })];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.other']);
  });

  it('a scale that was only a guess (a rough table): the other zoom is tried, and taken when its scale was measured', () => {
    mocks.scan = [byRims(18, 0, 'guess', true), byRims(8, 0, 'measured')];
    const { r } = scanFreePixels(cv, rgba, base);
    expect(mocks.calls.map((o) => o.zoom)).toEqual([1, 2]);
    expect(tags(r)).toEqual(['tag.measured']);
    expect(r.timings.retriedOtherZoom).toBe(1);
    // Two guesses: the one with more pieces, the first when both have as many.
    mocks.scan = [byRims(18, 0, 'guess', true), byRims(18, 0, 'guess too', true)];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.guess']);
    mocks.scan = [byRims(18, 0, 'guess', true), byRims(30, 0, 'guess too', true)];
    expect(tags(scanFreePixels(cv, rgba, base).r)).toEqual(['tag.guess too']);
  });

  it('…unless the scale was measured from them: a photo of pale pieces only is not scanned again', () => {
    const pale = (): ScanMarkerlessResult => ({
      ...result({ clean: 0 }),
      paleScale: true,
      pieces: Array.from({ length: 12 }, () => ({ ...piece(), byEdge: true })),
    });
    for (const scaleHint of [stale, null]) {
      mocks.scan = [pale];
      mocks.calls = [];
      const { r } = scanFreePixels(cv, rgba, { ...base, scaleHint });
      expect(mocks.calls).toHaveLength(1);
      expect(r.pieces).toHaveLength(12);
      expect(r.timings.retriedOtherZoom ?? r.timings.retriedNoHint).toBeUndefined();
    }
  });

  it('a hinted photo that is not placed but measured its scale (5 or more clean pieces) is not scanned again without the hint', () => {
    // Usually a good hint on a photo that doesn't match: scanning again gave the same answer at
    // 1.4–2× the time (check 2026-11-10). Only the other zoom is tried, as before.
    mocks.scan = [() => result({ registered: false, clean: 23, tag: 'hinted' }), () => result({ registered: false, tag: 'other' })];
    const { r } = scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: { pxPerMm: 3.34, maxSide: W } });
    expect(mocks.calls.map((o) => [o.ppmHint ?? null, o.zoom])).toEqual([
      [3.34, 1],
      [null, 2],
    ]);
    // The other zoom's scale pre-pass is its own.
    expect(mocks.calls[1]!.prePass).toBeUndefined();
    expect(tags(r)).toEqual(['tag.hinted']);
    expect(r.timings.retriedNoHint).toBeUndefined();
  });

  it('keeps the hinted result when the second scan is no better (the other zoom is tried as before)', () => {
    mocks.scan = [
      () => result({ registered: false, clean: 1, tag: 'hinted' }),
      () => result({ registered: false, tag: 'plain' }),
      () => result({ registered: false, tag: 'other' }),
    ];
    const { r } = scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: stale });
    expect(mocks.calls.map((o) => [o.ppmHint ?? null, o.zoom])).toEqual([
      [10.5, 1],
      [null, 1],
      [null, 2],
    ]);
    expect(tags(r)).toEqual(['tag.hinted']);
    expect(r.timings.retriedNoHint).toBeUndefined();
  });

  it('a good hint costs nothing extra', () => {
    mocks.scan = [() => result({ clean: 30, tag: 'hinted' })];
    scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: { pxPerMm: 7.1, maxSide: W } });
    expect(mocks.calls).toHaveLength(1);
  });

  it('no second scan when the hint is the nominal scale anyway (it would start from the same place)', () => {
    mocks.scan = [() => result({ clean: 2, tag: 'hinted' }), () => result({ clean: 2, tag: 'other' })];
    // 4.2 px/mm on a 4032 px photo: within 10 % of the nominal 4.
    scanFreePixels(cv, rgba, { ...base, scaleHint: { pxPerMm: 4.2, maxSide: W } });
    expect(mocks.calls.map((o) => o.zoom)).toEqual([1, 2]);
  });

  it('the hint is scaled to the photo size before it is compared', () => {
    // 8 px/mm on an 8064 px photo is 4 px/mm here: the nominal scale, so no second scan without it.
    mocks.scan = [() => result({ clean: 1, tag: 'hinted' }), () => result({ clean: 1, tag: 'other' })];
    scanFreePixels(cv, rgba, { ...base, scaleHint: { pxPerMm: 8, maxSide: 2 * W } });
    expect(mocks.calls.map((o) => [o.ppmHint ?? null, o.zoom])).toEqual([
      [4, 1],
      [null, 2],
    ]);
  });
});

describe('the finished-puzzle check comes before the retries', () => {
  it('a finished puzzle is not scanned again (its pieces are not used)', () => {
    mocks.grid = () => GRID;
    mocks.scan = [() => result({ clean: 0, regions: [PUZZLE], tag: 'hinted' })];
    const { r, finished } = scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: stale });
    expect(mocks.calls).toHaveLength(1);
    expect(finished).toBe(GRID);
    expect(tags(r)).toEqual(['tag.hinted']);
  });

  it('a seam count far from the box’s pieces is not a finished puzzle, so the other zoom is still tried', () => {
    mocks.grid = () => ({ ...GRID, cols: 32, rows: 35 });
    mocks.scan = [() => result({ clean: 0, regions: [PUZZLE] }), () => result({ clean: 0 })];
    const { finished } = scanFreePixels(cv, rgba, base);
    expect(mocks.calls).toHaveLength(2);
    expect(finished).toBeNull();
  });

  it('when the other-zoom scan replaces the result, the finished check is done again on its areas', () => {
    const other: FoundRegion = { ...PUZZLE, outlineImg: [111, 100, 3900, 100, 3900, 2900, 100, 2900] };
    mocks.grid = (q) => (q[0] === 111 ? GRID : null);
    mocks.scan = [() => result({ clean: 2, regions: [PUZZLE] }), () => result({ clean: 8, regions: [other], tag: 'other' })];
    const { r, finished } = scanFreePixels(cv, rgba, base);
    expect(r.timings.retriedOtherZoom).toBe(1);
    expect(finished).toBe(GRID);
  });

  it('without a piece count there is no finished check', () => {
    mocks.grid = () => GRID;
    mocks.scan = [() => result({ clean: 0, regions: [PUZZLE] }), () => result({ clean: 0 })];
    const { finished } = scanFreePixels(cv, rgba, { ...base, pieceCount: undefined });
    expect(finished).toBeNull();
    expect(mocks.calls).toHaveLength(2);
  });
});

describe('a finished puzzle found by its seams, whatever its colours (M10 part 11)', () => {
  const NET = GRID.cornersPx.map(([x, y]): [number, number] => [x + 1, y]);
  /** Read at the net's corners, not where the scan's joined area ends. */
  const byNet = (g: AssembledGrid | null) => (q: number[]) => (q[0] === NET[0]![0] ? g : null);
  const odd = (n: number) => Array.from({ length: n }, (): FoundRegion => ({ kind: 'object', outlineImg: square(500, 500, 200), outlineMm: [], areaMm2: 0 }));

  it('a photo of the puzzle: before the scan, which isn’t needed then; its loose pieces are found at its own scale', () => {
    mocks.net = NET;
    mocks.grid = byNet(GRID);
    mocks.foundAt = [piece({}, [3980, 500])];
    const { r, finished, looseFound } = scanFreePixels(cv, rgba, { ...base, catalog: [ROW], scaleHint: stale, ofPuzzle: true });
    expect(mocks.calls).toHaveLength(0);
    expect(finished).toBe(GRID);
    expect(looseFound).toEqual(mocks.foundAt);
    expect(mocks.findAt.map((o) => [o.pxPerMm, o.puzzle?.places])).toEqual([[gridPxPerMm(GRID, 18.6), PLACES]]);
    // Nothing to place on the table, and no scale for the next photo.
    expect([r.registered, r.pieces, r.pxPerMm]).toEqual([false, [], null]);
  });

  it('…and scanned as usual when it isn’t found so, or not as the grid that was chosen', () => {
    for (const grid of [null, { ...GRID, cols: 40, rows: 25 }]) {
      mocks.net = NET;
      mocks.netAsked = 0;
      mocks.grid = (q) => (q[0] === NET[0]![0] ? grid : GRID);
      mocks.calls = [];
      mocks.scan = [() => result({ clean: 8, regions: [PUZZLE], tag: 'scan' })];
      const { r, finished } = scanFreePixels(cv, rgba, { ...base, ofPuzzle: true });
      expect(mocks.calls).toHaveLength(1);
      expect(finished).toBe(GRID);
      expect(tags(r)).toEqual(['tag.scan']);
      expect(mocks.netAsked).toBe(1);
    }
  });

  it('a photo to scan pieces: only after the scan, where it saw a big joined area or many odd things, as a pale sky’s pieces are', () => {
    mocks.net = NET;
    mocks.grid = byNet(GRID);
    mocks.scan = [() => result({ clean: 8, regions: odd(24) })];
    expect(scanFreePixels(cv, rgba, base).finished).toBeNull();
    expect(mocks.netAsked).toBe(0);
    for (const regions of [odd(25), [PUZZLE]]) {
      mocks.scan = [() => result({ clean: 8, regions, pxPerMm: gridPxPerMm(GRID, 18.6) })];
      expect(scanFreePixels(cv, rgba, base).finished).toBe(GRID);
    }
  });

  it('not when it is found by its colours, as the grid that was chosen', () => {
    mocks.net = NET;
    mocks.grid = () => GRID;
    mocks.scan = [() => result({ clean: 8, regions: [PUZZLE] })];
    expect(scanFreePixels(cv, rgba, base).finished).toBe(GRID);
    expect(mocks.netAsked).toBe(0);
  });

  it('read by its colours at another count than its grid’s, and by its seams at the grid’s: that one', () => {
    mocks.net = NET;
    const short = { ...GRID, rows: 27 };
    mocks.grid = (q) => (q[0] === NET[0]![0] ? GRID : short);
    mocks.scan = [() => result({ clean: 8, regions: [PUZZLE] })];
    expect(scanFreePixels(cv, rgba, base).finished).toBe(GRID);
    mocks.net = null;
    mocks.scan = [() => result({ clean: 8, regions: [PUZZLE] })];
    expect(scanFreePixels(cv, rgba, base).finished).toBe(short);
  });

  it('looked for once, however often the photo is scanned', () => {
    mocks.scan = [() => result({ clean: 1, regions: odd(30) }), () => result({ clean: 2, regions: odd(30) }), () => result({ clean: 3, regions: odd(30) })];
    scanFreePixels(cv, rgba, { ...base, scaleHint: stale });
    expect(mocks.calls).toHaveLength(3);
    expect(mocks.netAsked).toBe(1);
  });

  it('only when its seams repeat as often as was counted, and, without a grid, up to all the box’s pieces', () => {
    mocks.net = NET;
    const asked = (g: AssembledGrid, grid: { cols: number; rows: number } | null) => {
      mocks.grid = byNet(g);
      mocks.scan = [() => result({ clean: 8 })];
      return scanFreePixels(cv, rgba, { ...base, grid, ofPuzzle: true }).finished;
    };
    expect(asked(GRID, null)).toBe(GRID);
    expect(asked({ ...GRID, colsExact: 36.6 }, null)).toBeNull();
    expect(asked({ ...GRID, rowsExact: 27.4 }, base.grid)).toBeNull();
    expect(asked({ ...GRID, cols: 35, rows: 27, colsExact: 35, rowsExact: 27 }, null)).toBeNull();
    expect(asked({ ...GRID, cols: 38, rows: 26, colsExact: 38, rowsExact: 26 }, null)).not.toBeNull();
  });

  it('with the rows whose pieces are only partly in place: the lines between those go on beyond the side found', () => {
    // 36 × 26 found of 36 × 28: a row above it, and then one more, stick out. Two lines by chance on the left are none.
    mocks.net = GRID.cornersPx.map(([x, y]): [number, number] => [x, y < 1000 ? 300 : y]);
    mocks.count = { nX: 36, nY: 26 };
    mocks.beyond = { '36x26': [5, 0, 0, 2], '36x27': [4, 3, 0, 2] };
    const read: number[][] = [];
    mocks.grid = (q) => (read.push(q.map(Math.round)), GRID);
    for (const grid of [null, base.grid]) {
      mocks.scan = [];
      expect(scanFreePixels(cv, rgba, { ...base, grid, ofPuzzle: true }).finished).toBe(GRID);
      expect(read.pop()).toEqual([100, 100, 3900, 100, 3900, 2900, 100, 2900]);
    }
  });
});

describe('loose pieces beside a finished puzzle', () => {
  // 36 × 28 cells of 100 px from (100, 100) to (3700, 2900).
  const grid = {
    cornersPx: [
      [100, 100],
      [3700, 100],
      [3700, 2900],
      [100, 2900],
    ] as Array<[number, number]>,
    cols: 36,
    rows: 28,
  };
  const side = Math.sqrt(0.79) * 100;

  it('counts whole pieces at least half a cell outside the puzzle, touching ones once', () => {
    const pieces = [
      piece({}, [3850, 500], side), // 1.5 cells right of the puzzle
      piece({ weak: true }, [500, 3000], side), // pale, 1 cell below
      piece({ clump: true }, [2000, 3150], 1.6 * side), // two touching pieces, 2.5 cells below
      piece({}, [2000, 1500], side), // on the puzzle (a false "piece" on its picture)
      piece({}, [3740, 1500], side), // 0.4 cell outside: an edge piece of the puzzle
      piece({ cut: true }, [3980, 600], side), // cut by the photo's edge
      piece({ weak: true, part: true }, [3900, 2000], side), // found only in part
      piece({}, [1000, 2990], 0.5 * side), // a scrap: a quarter of a piece
    ];
    expect(loosePiecesBeside(pieces, grid)).toBe(3);
  });

  it('the same with the corners the other way round, and none on an empty table', () => {
    const turned = { ...grid, cornersPx: [...grid.cornersPx].reverse() };
    expect(loosePiecesBeside([piece({}, [3850, 500], side), piece({}, [2000, 1500], side)], turned)).toBe(1);
    expect(loosePiecesBeside([], grid)).toBe(0);
  });

  it('but no coin, matchbox or corner of a box: they have nothing of a piece (M10 part 12)', () => {
    const coin = Array.from({ length: 60 }, (_, i) => [3850 + 45 * Math.cos((i * Math.PI) / 30), 700 + 45 * Math.sin((i * Math.PI) / 30)]).flat();
    const corner = [3800, 1000, 3920, 1010, 3815, 1130];
    const strip = [3790, 1500, 3830, 1500, 3830, 1760, 3790, 1760];
    for (const outlineImg of [coin, corner, strip]) expect(loosePiecesBeside([{ outlineImg, flags: {} }], grid)).toBe(0);
    expect(loosePiecesBeside([piece({}, [3850, 500], side)], grid)).toBe(1);
  });

  it('counts the pieces lying on the puzzle, at least a cell in from its edge (review 2026-11-11)', () => {
    const pieces = [
      piece({}, [2000, 1500], side), // on the picture
      piece({ clump: true }, [1000, 800], 1.6 * side), // two touching ones in a hole
      piece({ weak: true }, [3000, 2000], side), // a pale one
      piece({ weak: true }, [3650, 1500], 0.6 * side), // a false blob of the print by its edge (0.5 cell in)
      piece({}, [1500, 1500], 0.5 * side), // a scrap
      piece({ weak: true, part: true }, [2500, 2500], side), // found only in part
      piece({}, [3850, 500], side), // beside the puzzle
    ];
    expect(piecesOnPuzzle(rgba, pieces, { ...grid, gaps: [] })).toEqual({ pieces: 3, inHoles: false });
    expect(piecesOnPuzzle(rgba, [], { ...grid, gaps: [] })).toEqual({ pieces: 0, inHoles: false });
  });

  it('…only those that are loose pieces, and says when one lies in a hole (M10 part 11)', () => {
    const pieces = [piece({}, [1000, 1500], side), piece({}, [2000, 1500], side), piece({}, [3000, 1500], side)];
    mocks.on = (x) => (x < 1500 ? null : 'on the print');
    expect(piecesOnPuzzle(rgba, pieces, { ...grid, gaps: [] })).toEqual({ pieces: 2, inHoles: false });
    mocks.on = (x) => (x < 1500 ? 'in a hole' : null);
    expect(piecesOnPuzzle(rgba, pieces, { ...grid, gaps: [] })).toEqual({ pieces: 1, inHoles: true });
    // Something lies there though no outline of it was found.
    mocks.on = () => null;
    mocks.filled = true;
    expect(piecesOnPuzzle(rgba, pieces, { ...grid, gaps: [] })).toEqual({ pieces: 0, inHoles: true });
  });

  it('the puzzle’s own scale: one cell is one piece pitch', () => {
    expect(gridPxPerMm(grid, 18.6)).toBeCloseTo(100 / 18.6, 6);
  });
});

describe('the loose pieces of a finished puzzle found at the scan’s scale or again at the puzzle’s own', () => {
  // GRID: 36 × 28 cells of about 103 px, so about 5.5 px/mm at an 18.6 mm pitch.
  const own = gridPxPerMm(GRID, 18.6);
  const finishedAt = (o: Parameters<typeof result>[0]) => {
    mocks.grid = () => GRID;
    mocks.scan = [() => result({ clean: 3, regions: [PUZZLE], tag: 'scan', ...o })];
    return scanFreePixels(cv, rgba, base);
  };

  it('a scan that settled within RESCALE_LIMIT of the puzzle’s scale: its own pieces are counted, nothing is found again', () => {
    for (const k of [0.75, 1, 1.25]) {
      mocks.findAt = [];
      const { finished, looseFound } = finishedAt({ pxPerMm: k * own });
      expect(finished, String(k)).toBe(GRID);
      expect(looseFound, String(k)).toBeUndefined();
      expect(mocks.findAt, String(k)).toHaveLength(0);
    }
  });

  it('placed at a scale far from the puzzle’s own: one detection at the puzzle’s scale, nothing else changes', () => {
    // IMG_9244 with the batch's catalog and a 2.86 px/mm hint settled at 1.15 px/mm, the puzzle's
    // own scale being 3.49: 0 loose pieces counted instead of about 14 (review 2026-11-10).
    mocks.foundAt = [piece({}, [3980, 500])];
    const { r, finished, looseFound } = finishedAt({ pxPerMm: 0.65 * own });
    // (On the puzzle only where something may lie: looked at all over, it would be cut into its own pieces.)
    expect(mocks.findAt).toEqual([
      { pxPerMm: own, zoom: 1, table: null, pieceAreaMm2: 0.79 * 18.6 * 18.6, puzzle: { corners: GRID.cornersPx, places: PLACES } },
    ]);
    expect(looseFound).toEqual(mocks.foundAt);
    expect(finished).toBe(GRID);
    expect(tags(r)).toEqual(['tag.scan']);
    expect(r.pieces).toHaveLength(3);
    expect(mocks.calls).toHaveLength(1);
  });

  it('not placed: the scale its pieces were found at counts; when it is not known, nothing is found again', () => {
    finishedAt({ registered: false, unplacedPxPerMm: 1.4 * own });
    expect(mocks.findAt.map((o) => o.pxPerMm)).toEqual([own]);
    mocks.findAt = [];
    expect(finishedAt({ registered: false, unplacedPxPerMm: 1.2 * own }).looseFound).toBeUndefined();
    expect(finishedAt({ registered: false }).looseFound).toBeUndefined();
    expect(mocks.findAt).toHaveLength(0);
  });

  it('the pieces found again are marked "found only in part" as a scan marks them', () => {
    mocks.foundAt = [...Array.from({ length: 8 }, (_, i) => piece({}, [300 + 200 * i, 3000])), piece({}, [3980, 500], 30)];
    const { looseFound } = finishedAt({ pxPerMm: 2 * own });
    expect(looseFound!.map((p) => Boolean(p.flags.part))).toEqual([false, false, false, false, false, false, false, false, true]);
  });

  it('not for a photo that is not a finished puzzle', () => {
    mocks.scan = [() => result({ clean: 8, pxPerMm: 0.5 * own })];
    expect(scanFreePixels(cv, rgba, base).looseFound).toBeUndefined();
    expect(mocks.findAt).toHaveLength(0);
  });
});
