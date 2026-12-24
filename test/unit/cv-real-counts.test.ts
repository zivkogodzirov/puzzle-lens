/**
 * Hand-counted pieces on the owner's real photos (M10 part 1): every piece-finding change is
 * measured against these counts, not guessed. The photos are in test/fixtures/real (kept out of git;
 * skipped when missing, as on GitHub); the labels, numbers only, in test/fixtures/real-labels/
 * (format in each file's `_about`): every loose piece's centre, counted by eye on 1:1 crops, and
 * the built puzzle's outline.
 *
 * Each photo goes through the app's own scan, as Scan's first photo of a project runs it in the
 * reader worker (scanFreePixels: no catalog, no scale hint, 1×, overview, the 1000-piece box and its
 * 28 × 36 grid), and the outlines it reports (for a finished puzzle, those the loose pieces are
 * counted from) are matched to the labels one to one: an outline not flagged clump or cut whose
 * centre is within half a piece pitch of a label that lies inside it, nearest first. Then per photo:
 * - one by one: a labelled piece matched that way (outlined on its own, correctly);
 * - in clump: not matched, but in an outline flagged clump (inside it or within a quarter pitch of
 *   it): found, not outlined on its own;
 * - missed: neither (also when it is merged into another piece's outline without the clump flag, or
 *   only part of it is outlined);
 * - false: an outline (not cut) on no labelled piece at all, off / on the built picture;
 * - twice: two outlines (not cut) of the same thing: they share a quarter of the smaller one or more;
 * - beside: an outline (not cut) on something that is no table (the label's `ignore`): the puzzle's
 *   box, the table's rim, the floor, a coin. Not among the false ones: on many photos such things are heaps.
 * Recall = one by one / pieces, found = (one by one + in clump) / pieces, precision = outlines on
 * a piece / (those + false ones); cut outlines and those only on doubtful pieces are left out.
 * And the "?" (M10 part 5): how many outlines that are wrong by eye have one, and how many others.
 *
 * The floors are the numbers of the last change (no regression); the bar is 98 % (PLAN, Known issues).
 * A change that moves a number on purpose updates FLOOR here with the reason in its report.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanFreePixels } from '../../src/cv/scanFreePixels';
import type { FoundPiece } from '../../src/cv/pieceFinder';
import { outlineOverlap } from '../../src/geo/outlines';
import { getCv, type Cv } from '../helpers/cv';
import { resizeBuffer } from '../helpers/images';
import { paintOut } from '../helpers/paintOut';
import { decodeRgba, REAL_DIR } from '../helpers/realFixtures';

const LABEL_DIR = fileURLToPath(new URL('../fixtures/real-labels/', import.meta.url));

interface LabelFile {
  photo: string;
  size: [number, number];
  sidePx: number;
  picture: number[][];
  holes: number[][];
  ignore: number[][];
  wrongOutlines: number[];
  openOutlines: number[];
  pieces: Array<{ x: number; y: number; tag: string; unsure?: boolean }>;
}

const labels: LabelFile[] = readdirSync(LABEL_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(LABEL_DIR + f, 'utf8')) as LabelFile)
  // REAL_PHOTOS=IMG_9374,IMG_9375: only these (to run it in parts at the same time; alone it takes 2 minutes).
  .filter((l) => existsSync(`${REAL_DIR}${l.photo}.jpeg`) && (!process.env.REAL_PHOTOS || process.env.REAL_PHOTOS.split(',').includes(l.photo)));

/**
 * One by one at least, found (one by one + in clump) at least, false at most; twice at most, where it isn't 0.
 * M10 split (touching pieces split, single pieces un-flagged, false pieces on the built picture dropped):
 * one by one and false updated to the new numbers. Found is 1 lower on three photos, each looked at on a crop:
 * IMG_9127 a pale piece mostly outside the touching outline it was counted in (the outline is now cut into
 * the 3 pieces it holds, and none of them covers it); IMG_9244 a loose piece lying on the built picture whose
 * outline was a pale part of it (dropped with the false pieces there; that photo is a finished puzzle, so
 * nothing on its picture is catalogued anyway); IMG_9246 a piece whose traced outline bites into its middle
 * (as on main): it is now a single piece, and its label falls in the bite.
 * Review fixes (2026-11-11): one by one 14 → 13 on IMG_9245 and 41 → 39 on IMG_9246, on purpose: those "pieces" were parts of
 * wrong splits (IMG_9245: one piece cut in two, its label in one half; IMG_9246: two pieces cut in three, two parts holding a
 * label each), now left as one touching outline (found, in clump). Each part of every split on the 11 photos was checked
 * against the labels: every part left holds exactly one piece centre.
 * M10 part 4 (2026-12-22): 8 of the points counted in part 1 were on bare table or a second one on the same piece, and were
 * corrected (IMG_9127, 9224, 9245, 9246). On the corrected labels the code before part 4 has 48/55/0, 55/64/4, 12/16/0 and
 * 38/52/1 there, so the lower floors on these four are the labels', not the finder's.
 * M10 part 5 (2026-12-22), the "?": caught = wrong outlines with one, at least; askedMax = right ones with one, at most (0 if not
 * given). Before, it meant a pale piece: on the 11 skyline photos 574 right outlines had one, and 47 wrong ones had none. The table on
 * IMG_9245 and 9246 is too rough for the check: there it still means that.
 * M10 part 6 (2026-12-23), touching pieces: what is about one piece big is no longer marked as touching, but is one piece, or has a "?"
 * (splitClumps.ts step 4). One by one 18 more; found 6 fewer on IMG_9127, 9244 and 9246: pieces beside such an outline, or two that it takes
 * in, counted as "in clump" until then. Those outlines were judged by eye (added to wrongOutlines), so caught is higher there. The two right
 * ones with a "?" on IMG_9375 were touching ones as well (with the iPhone's own pixels they are single pieces).
 * M10 part 7 (2026-12-23), the puzzle's box: besideMax = outlines on something beside the table, at most (0 if not given). Before, 2, 3, 1
 * and 5 on IMG_9374, 9377, 9381 and 9383: the puzzle piece printed on the box, its letters, its sides. What is left: a coin each on IMG_9274
 * and 9383, and on IMG_9377 the narrow side of the small box, twice (not with WebKit's pixels).
 * M10 part 8 (2026-12-24), outlines with a "?" are drawn anew (redrawOutline.ts). The lists of wrong ones on IMG_9127, 9224, 9263 and the
 * skyline photos were judged again by eye, more strictly than before (half a knob missing is wrong): of the 108 on the skyline photos 52 are
 * right now, 11 have a small flaw (openOutlines), 42 are still wrong, and 3 were on a box and are gone. So caught is lower. If outlines were
 * no longer drawn anew, the old wrong ones would come back with their "?" and count as right ones with one: askedMax.
 * M10 part 9 (2026-12-24), pieces by their rims (rimPieces.ts): one by one 182 → 285 of 351 on the first five. The 338 outlines on the 22
 * photos that are new or changed were judged by eye like those of part 8: 73 are wrong, 15 have a small flaw, and 21 that were on the lists are
 * right now. Two false ones more on IMG_9224, one on 9244 and one on 9246: built pieces at the puzzle's edge, a corner of the printed lid, the
 * lid between pieces. One by one is 1 lower on IMG_9375: that piece still has its wrong outline with a "?", but now with a bite where the
 * label's point is.
 * M10 part 10 (2026-12-24), a coin and bare table are no pieces (notPieces.ts): the coins on IMG_9274 and 9383 are gone, nothing else changed.
 */
const FLOOR: Record<string, { single: number; found: number; falseMax: number; twiceMax?: number; besideMax?: number; caught?: number; askedMax?: number }> = {
  // Twice: a heap of pale pieces lying on each other (3 before part 4, 2 before part 9).
  IMG_9127: { single: 53, found: 54, falseMax: 0, twiceMax: 1, caught: 8 },
  IMG_9224: { single: 87, found: 90, falseMax: 6, caught: 7, askedMax: 7 },
  IMG_9244: { single: 43, found: 46, falseMax: 6, caught: 11, askedMax: 3 },
  IMG_9245: { single: 23, found: 23, falseMax: 0, caught: 1 },
  IMG_9246: { single: 79, found: 81, falseMax: 2, caught: 2, askedMax: 2 },
  IMG_9263: { single: 26, found: 26, falseMax: 0 },
  IMG_9264: { single: 26, found: 26, falseMax: 0 },
  IMG_9274: { single: 21, found: 21, falseMax: 0, caught: 1 },
  IMG_9276: { single: 21, found: 21, falseMax: 0, caught: 1 },
  IMG_9280: { single: 8, found: 8, falseMax: 10, caught: 11 },
  IMG_9281: { single: 18, found: 18, falseMax: 0 },
  // The owner's second puzzle (a city skyline, many near-white sky pieces) on the cream table, ~120 pieces each, hand-counted:
  // 4 photos in M10 part 2 (2026-11-17), the other 7 in M10 part 4 (2026-12-22).
  // One by one / found / false on the first 4 (IMG_9375, 9377, 9380, 9383):
  // - before part 2: 78/79/0, 77/79/0, 93/96/0, 83/84/4;
  // - part 2 (the white-step rule, SEG.whiteStep): 105/106/0, 104/106/0, 112/112/0, 100/106/3;
  // - part 3 (a lamp's shine, SEG.shine): 108/109/0, 107/109/0, 112/112/0, 101/107/3. The 4 white pieces at the rim of the shine on
  //   IMG_9375 were not among the 3 won there, as first written: they were still missed;
  // - part 4 (the second look by the pieces' edges, SEG.secondLook): below. On all 11: 150 → 6 missed of 1316. IMG_9378, 9379 and
  //   9381 lost 20, 25 and 17 pieces before it, 8 to 14 of them each inside a shine that part 3's rule did not see through.
  IMG_9374: { single: 119, found: 119, falseMax: 0, caught: 1, askedMax: 1 },
  IMG_9375: { single: 119, found: 119, falseMax: 0, caught: 6, askedMax: 2 },
  IMG_9376: { single: 120, found: 120, falseMax: 0, caught: 2 },
  IMG_9377: { single: 119, found: 119, falseMax: 0, besideMax: 2 },
  IMG_9378: { single: 119, found: 119, falseMax: 0 },
  IMG_9379: { single: 119, found: 119, falseMax: 0, caught: 3 },
  IMG_9380: { single: 120, found: 120, falseMax: 0, caught: 1 },
  IMG_9381: { single: 117, found: 117, falseMax: 0, caught: 3 },
  IMG_9382: { single: 119, found: 119, falseMax: 0, caught: 3 },
  IMG_9383: { single: 119, found: 119, falseMax: 0, caught: 3 },
  IMG_9384: { single: 119, found: 119, falseMax: 0, caught: 2 },
};

interface Counts {
  pieces: number;
  single: number;
  clump: number;
  missed: number;
  falseOff: number;
  falseOn: number;
  /** Outlines counted for precision (not cut, not ignored, not only on doubtful pieces). */
  outlines: number;
  /** Of those, the ones on a real piece (matched one by one, or a clump holding one). */
  onPiece: number;
  /** Pairs of outlines of the same thing (see the header). */
  twice: number;
  /** Outlines on something beside the table (see the header). */
  beside: number;
  /** Single outlines that are wrong by eye; those of them with a "?"; right ones with a "?". */
  wrong: number;
  caught: number;
  asked: number;
}

function inside(poly: number[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, n = poly.length, j = n - 2; i < n; j = i, i += 2) {
    const xi = poly[i]!;
    const yi = poly[i + 1]!;
    const xj = poly[j]!;
    const yj = poly[j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function edgeDistance(poly: number[], x: number, y: number): number {
  let best = Infinity;
  for (let i = 0, n = poly.length, j = n - 2; i < n; j = i, i += 2) {
    const ax = poly[j]!;
    const ay = poly[j + 1]!;
    const dx = poly[i]! - ax;
    const dy = poly[i + 1]! - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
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
  if (Math.abs(a) < 1e-9) return [o[0]!, o[1]!];
  return [cx / (3 * a), cy / (3 * a)];
}

const none = (): Counts => ({
  pieces: 0,
  single: 0,
  clump: 0,
  missed: 0,
  falseOff: 0,
  falseOn: 0,
  outlines: 0,
  onPiece: 0,
  twice: 0,
  beside: 0,
  wrong: 0,
  caught: 0,
  asked: 0,
});

/** Matches the outlines to the labels and counts (see the header). */
function countAgainst(L: LabelFile, found: Array<Pick<FoundPiece, 'outlineImg' | 'outlineMm' | 'flags'>>): Counts {
  const scored = (p: LabelFile['pieces'][number]) => !p.unsure && p.tag !== 'cut-by-edge';
  const outs = found
    .filter((p) => p.outlineImg.length >= 6)
    .map((p) => ({ o: p.outlineImg, f: p.flags, c: centroid(p.outlineImg) }))
    .filter((p) => !L.ignore.some((g) => inside(g, p.c[0], p.c[1])));
  // One to one, nearest first: an outline (not clump, not cut) and a label within half a pitch, inside it.
  const pairs: Array<{ d: number; i: number; j: number }> = [];
  outs.forEach((p, i) => {
    if (p.f.clump || p.f.cut) return;
    L.pieces.forEach((l, j) => {
      const d = Math.hypot(p.c[0] - l.x, p.c[1] - l.y);
      if (d <= 0.5 * L.sidePx && inside(p.o, l.x, l.y)) pairs.push({ d, i, j });
    });
  });
  pairs.sort((a, b) => a.d - b.d);
  // Nearest pairs first, each outline and each label used once.
  const outTaken = new Set<number>();
  const labTaken = new Set<number>();
  for (const { i, j } of pairs) {
    if (outTaken.has(i) || labTaken.has(j)) continue;
    outTaken.add(i);
    labTaken.add(j);
  }
  // In a clump, or on a piece at all: inside the outline, or within a quarter pitch of it (a clump's
  // traced outline can leave out a pale piece's centre, IMG_9127).
  const covers = (o: number[], l: { x: number; y: number }) => inside(o, l.x, l.y) || edgeDistance(o, l.x, l.y) <= 0.25 * L.sidePx;
  const r = none();
  const whole = found.filter((p) => !p.flags.cut);
  whole.forEach((a, i) => (r.twice += whole.slice(i + 1).filter((b) => outlineOverlap(a.outlineMm, b.outlineMm) >= 0.25).length));
  r.beside = whole.filter((p) => p.outlineImg.length >= 6 && L.ignore.some((g) => inside(g, ...centroid(p.outlineImg)))).length;
  L.pieces.forEach((l, j) => {
    if (!scored(l)) return;
    r.pieces++;
    if (labTaken.has(j)) r.single++;
    else if (outs.some((p) => p.f.clump && !p.f.cut && covers(p.o, l))) r.clump++;
    else {
      r.missed++;
      missedByTag[l.tag] = (missedByTag[l.tag] ?? 0) + 1;
    }
  });
  const judged = (centres: number[], [x, y]: [number, number]) =>
    centres.some((v, i) => i % 2 === 0 && Math.hypot(v - x, centres[i + 1]! - y) < 0.1 * L.sidePx);
  for (const p of outs) {
    if (p.f.cut || p.f.clump) continue;
    if (judged(L.wrongOutlines, p.c)) {
      r.wrong++;
      if (p.f.weak) r.caught++;
    } else if (p.f.weak && !judged(L.openOutlines, p.c)) r.asked++;
  }
  outs.forEach((p) => {
    if (p.f.cut) return;
    const held = L.pieces.filter((l) => covers(p.o, l));
    if (held.some(scored)) {
      r.outlines++;
      r.onPiece++;
      return;
    }
    // On a doubtful or cut-by-edge piece only: neither right nor false.
    if (held.length) return;
    r.outlines++;
    const onPicture = L.picture.some((g) => inside(g, p.c[0], p.c[1])) && !L.holes.some((g) => inside(g, p.c[0], p.c[1]));
    if (onPicture) r.falseOn++;
    else r.falseOff++;
  });
  return r;
}

/** Missed pieces by their label's tag, all photos together (where the misses are). */
const missedByTag: Record<string, number> = {};

async function load(cv: Cv, L: LabelFile) {
  let img = await decodeRgba(`${REAL_DIR}${L.photo}.jpeg`);
  const s = 4032 / Math.max(img.width, img.height);
  if (s < 1) img = resizeBuffer(cv, img, 4, Math.round(img.width * s), Math.round(img.height * s), cv.INTER_AREA);
  expect([img.width, img.height]).toEqual(L.size);
  return img;
}

/** The outlines the app shows for a photo (for a finished puzzle the ones it counts the loose pieces from), and its scale. */
function scan(cv: Cv, img: Awaited<ReturnType<typeof load>>, pxPerMm?: number): { found: FoundPiece[]; pxPerMm: number; ms: number } {
  const t0 = performance.now();
  const { r, looseFound } = scanFreePixels(cv, img, {
    catalog: [],
    pitchMm: 18.6,
    zoom: 1,
    kind: 'overview',
    table: null,
    pieceCount: 1000,
    grid: { cols: 28, rows: 36 },
    scaleHint: pxPerMm ? { pxPerMm, maxSide: Math.max(img.width, img.height) } : null,
  });
  const found = looseFound ?? (r.registered ? r.pieces : (r.unplaced ?? []));
  return { found, pxPerMm: r.pxPerMm ?? r.unplacedPxPerMm ?? 0, ms: performance.now() - t0 };
}

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)} %` : '-');

describe.skipIf(labels.length === 0)('real photos, hand-counted pieces (scan as the first photo of a project)', () => {
  it('pieces outlined one by one, in clumps, missed, false; no fewer than on main', async () => {
    const cv = await getCv();
    const rows: string[] = [];
    const total = none();
    const got: Record<string, Counts> = {};
    for (const L of labels) {
      const { found, ms } = scan(cv, await load(cv, L));
      const c = countAgainst(L, found);
      got[L.photo] = c;
      for (const k of Object.keys(total) as Array<keyof Counts>) total[k] += c[k];
      rows.push(row(L.photo, c, `${(ms / 1000).toFixed(1)} s`));
    }
    rows.push(row('all', total, ''));
    console.log(
      [
        'photo     pieces  one-by-one  in-clump  missed  false-off  false-on  recall  found  precision  wrong with "?"  right with "?"  time',
        ...rows,
        `missed by tag: ${Object.entries(missedByTag)
          .sort((a, b) => b[1] - a[1])
          .map(([t, n]) => `${t} ${n}`)
          .join(', ')}`,
        `FLOOR: ${JSON.stringify(Object.fromEntries(Object.entries(got).map(([k, c]) => [k, { single: c.single, found: c.single + c.clump, falseMax: c.falseOff + c.falseOn, twiceMax: c.twice, besideMax: c.beside, caught: c.caught, askedMax: c.asked }])))}`,
      ].join('\n'),
    );
    for (const [photo, c] of Object.entries(got)) {
      const f = FLOOR[photo];
      if (!f) continue;
      expect(c.single, `${photo}: pieces outlined one by one`).toBeGreaterThanOrEqual(f.single);
      expect(c.single + c.clump, `${photo}: pieces found (one by one or in a clump)`).toBeGreaterThanOrEqual(f.found);
      expect(c.falseOff + c.falseOn, `${photo}: false pieces`).toBeLessThanOrEqual(f.falseMax);
      expect(c.twice, `${photo}: two outlines of the same thing`).toBeLessThanOrEqual(f.twiceMax ?? 0);
      expect(c.beside, `${photo}: outlines on the box and other things beside the table`).toBeLessThanOrEqual(f.besideMax ?? 0);
      expect(c.caught, `${photo}: wrong outlines with a "?"`).toBeGreaterThanOrEqual(f.caught ?? 0);
      expect(c.asked, `${photo}: right outlines with a "?"`).toBeLessThanOrEqual(f.askedMax ?? 0);
    }
  }, 600_000);

  const sky = labels.find((l) => l.photo === 'IMG_9378');

  // The second photo of a batch starts at the first one's scale, not at the nominal one: here 28 % above it. The finder looks at
  // the photo in another size then, and the counts must hold there too (SEG.softArea: 99 one by one and 104 found at 0.2).
  it.skipIf(!sky)(
    'the same photo started at the scale of the photo before it',
    async () => {
      const cv = await getCv();
      const c = countAgainst(sky!, scan(cv, await load(cv, sky!), 5.109).found);
      expect(c.single).toBeGreaterThanOrEqual(108);
      expect(c.single + c.clump).toBeGreaterThanOrEqual(117);
      expect(c.falseOff + c.falseOn).toBe(0);
    },
    60_000,
  );

  // A batch of sky pieces: the other pieces painted over with table. No piece is clean enough to measure the scale from then; it
  // came out 22 % too small without the second try in WEAK_SCALE's part of scanMarkerless.
  it.skipIf(!sky)(
    'a photo of its 38 palest pieces only',
    async () => {
      const cv = await getCv();
      const img = await load(cv, sky!);
      const all = scan(cv, img);
      const pale = sky!.pieces.filter((l) => l.tag === 'pale' && !l.unsure);
      const others = sky!.pieces.filter((l) => !pale.includes(l));
      const holds = (o: number[], ls: typeof pale) => ls.some((l) => inside(o, l.x, l.y));
      const outlines = all.found.map((p) => p.outlineImg).filter((o) => !holds(o, pale));
      const r = 0.7 * sky!.sidePx;
      for (const { x, y } of others) if (!outlines.some((o) => inside(o, x, y))) outlines.push([x - r, y - r, x + r, y - r, x + r, y + r, x - r, y + r]);
      const got = scan(cv, paintOut(cv, img, outlines));
      const c = countAgainst({ ...sky!, pieces: pale }, got.found);
      console.log(`IMG_9378, pale pieces only: ${JSON.stringify(c)}, scale ${(got.pxPerMm / all.pxPerMm).toFixed(3)} of the whole photo's`);
      expect(c.pieces).toBe(38);
      expect(c.single).toBeGreaterThanOrEqual(36);
      expect(c.falseOff + c.falseOn).toBeLessThanOrEqual(1);
      expect(Math.abs(got.pxPerMm / all.pxPerMm - 1)).toBeLessThan(0.04);
    },
    60_000,
  );
});

function row(name: string, c: Counts, time: string): string {
  const cols = [
    name.padEnd(9),
    String(c.pieces).padStart(6),
    String(c.single).padStart(11),
    String(c.clump).padStart(9),
    String(c.missed).padStart(7),
    String(c.falseOff).padStart(10),
    String(c.falseOn).padStart(9),
    pct(c.single, c.pieces).padStart(7),
    pct(c.single + c.clump, c.pieces).padStart(6),
    pct(c.onPiece, c.outlines).padStart(10),
    `${c.caught} of ${c.wrong}`.padStart(15),
    String(c.asked).padStart(15),
    time.padStart(6),
  ];
  return cols.join(' ');
}
