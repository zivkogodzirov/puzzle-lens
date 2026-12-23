/**
 * The second look (M10 part 4, SEG.secondLook, src/cv/surfaces.ts): pieces found by the edge all round them, on a smooth one-colour
 * table. Its parts one by one on small drawn images, then whole drawn tables through the piece finder. The owner's photos are
 * measured in cv-real-counts.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SEG, type FindResult } from '../../src/cv/pieceFinder';
import { closedAreas, markBuilt, near, pieceSurfaces, plainThings, smoothTable, softShare, solidMiddle, SURF, tableFlow } from '../../src/cv/surfaces';
import type { SmallRgb } from '../../src/cv/tableModel';
import type { Vec2 } from '../../src/project/types';
import { cvCounters } from '../../src/cv/scope';
import { outlineOverlap } from '../../src/project/catalog';
import { getCv, type Cv } from '../helpers/cv';
import {
  asSmall,
  DARK,
  drawTable,
  findOn,
  inOutline,
  measure,
  MIXED,
  patternedTable,
  piece,
  pieceShape,
  PINK,
  randomTable,
  rect,
  ROWS,
  shadowsAndLamps,
  TABLE,
  tray,
  type Drawn,
  type DrawOptions,
  type Point,
  type Rgb,
  type Thing,
} from '../helpers/drawnTable';

const SEG0 = { ...SEG };
const SURF0 = { ...SURF };
afterEach(() => {
  Object.assign(SEG, SEG0);
  Object.assign(SURF, SURF0);
  expect(cvCounters.liveScoped).toBe(0);
});

// ---- Small drawn images: a piece is 54 px (the finder's 3 px per mm) ---------------------------------

const HALF = 27;
const PIECE_PX = 3200;
const W = 480;
const H = 360;
const small = (at: Point, rgb: Thing['rgb'] = PINK, more: Partial<Thing> = {}): Thing =>
  piece(at, rgb, { ...pieceShape(at, HALF), shadow: { px: 2, dark: 0.75 }, ...more });

function look(
  cv: Cv,
  things: Thing[],
  o: DrawOptions = {},
): { img: SmallRgb; allowed: Uint8Array; isTable: (p: number) => boolean; smooth: NonNullable<ReturnType<typeof smoothTable>> } {
  const img = asSmall(drawTable(things, { width: W, height: H, noise: 3, ...o }));
  const { width: w, height: h } = img;
  const allowed = new Uint8Array(w * h).fill(1);
  const isTable = (p: number) => !things.some((t) => t.has(p % w, Math.floor(p / w)));
  const smooth = smoothTable(cv, img, allowed, isTable, () => false, PIECE_PX);
  expect(smooth).not.toBeNull();
  return { img, allowed, isTable, smooth: smooth! };
}

const found = (cv: Cv, things: Thing[], o: DrawOptions = {}): number[][] => {
  const { img, allowed, smooth } = look(cv, things, o);
  return pieceSurfaces(img, { allowed, smooth, taken: new Uint8Array(allowed.length), piecePx: PIECE_PX }).pieces;
};

/** Share of a thing's pixels in a list, and of the list's pixels on the thing. */
function overlap(px: number[], t: Thing, w = W, h = H): { of: number; on: number } {
  let all = 0;
  for (let p = 0; p < w * h; p++) if (t.has(p % w, Math.floor(p / w))) all++;
  const hits = px.filter((p) => t.has(p % w, Math.floor(p / w))).length;
  return { of: hits / all, on: hits / px.length };
}

describe('pieceSurfaces: smooth surfaces with an edge all round', () => {
  it("finds a piece in the table's colour, all of it and nothing else, and leaves one alone that was already found", async () => {
    const cv = await getCv();
    const things = [small([140, 180]), small([330, 180])];
    const all = found(cv, things);
    expect(all).toHaveLength(2);
    things.forEach((t) => {
      const best = all.map((px) => overlap(px, t)).sort((a, b) => b.of - a.of)[0]!;
      expect(best.of).toBeGreaterThan(0.9);
      expect(best.on).toBeGreaterThan(0.85);
    });
    const { img, allowed, smooth } = look(cv, things);
    const taken = Uint8Array.from(allowed, (_, p) => (things[0]!.has(p % W, Math.floor(p / W)) ? 1 : 0));
    const rest = pieceSurfaces(img, { allowed, smooth, taken, piecePx: PIECE_PX }).pieces;
    expect(rest).toHaveLength(1);
    expect(overlap(rest[0]!, things[1]!).of).toBeGreaterThan(0.9);
  });

  it('a piece with a line of print across it is one piece; a coin (two halves) is none', async () => {
    const cv = await getCv();
    const at: Point = [150, 180];
    const across = (x: number): Rgb => (Math.abs(x - at[0] - 4) < 2 ? [120, 105, 105] : PINK);
    const one = found(cv, [small(at, across)]);
    expect(one).toHaveLength(1);
    expect(overlap(one[0]!, small(at)).of).toBeGreaterThan(0.85);
    SURF.joinAreaMax = 0;
    const apart = found(cv, [small(at, across)]);
    expect(Math.max(0, ...apart.map((px) => overlap(px, small(at)).of)), 'without the rule').toBeLessThan(0.7);
    SURF.joinAreaMax = SURF0.joinAreaMax;
    const coin: Thing = {
      has: (x, y) => Math.hypot(x - 330, y - 180) < 33,
      box: [280, 130, 380, 230],
      rgb: (x) => (Math.abs(x - 330) < 2 ? [110, 100, 90] : [206, 188, 160]),
      rim: { px: 2, dark: 0.6 },
      shadow: { px: 2, dark: 0.7 },
    };
    expect(found(cv, [coin])).toHaveLength(0);
  });

  it('light from one side: a faint edge along that side will do; bare table in such a line is no piece', async () => {
    const cv = await getCv();
    const at: Point = [240, 180];
    const lit = (hi: number, lo: number) => ({ px: 1.5, dark: (x: number, y: number) => (x - at[0] > y - at[1] ? hi : lo) });
    const pale: Rgb = [212, 194, 190];
    const one = [small(at, pale, { rim: lit(0.93, 0.7), shadow: { px: 3, dark: 0.65 } })];
    expect(found(cv, one)).toHaveLength(1);
    // Fainter still, with a weak shadow.
    expect(found(cv, [small(at, pale, { rim: lit(0.95, 0.85), shadow: { px: 3, dark: 0.85 } })])).toHaveLength(1);
    expect(found(cv, [small(at, TABLE, { rim: lit(0.93, 0.7), shadow: { px: 3, dark: 0.65 } })]), "the table's own colour").toHaveLength(0);
  });
});

/** A built puzzle's frame: a band of dark print, `band` px wide, with the table inside it. */
const frame = (x0: number, y0: number, x1: number, y1: number, band: number): Thing => {
  const out = rect(x0, y0, x1, y1);
  const hole = rect(x0 + band, y0 + band, x1 - band, y1 - band);
  return { has: (x, y) => out.has(x, y) && !hole.has(x, y), box: out.box, rgb: (x, y) => (((x >> 3) + (y >> 3)) % 2 ? [70, 80, 110] : [120, 90, 70]) };
};
const corners = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

describe('smoothTable: the table by its edges', () => {
  it('takes in the table inside a frame, but not a lid of another tint, nor a small patch', async () => {
    const cv = await getCv();
    const inside = (sm: { table: Uint8Array }, x: number, y: number) => sm.table[y * W + x] === 1;
    // 360 × 240 px outside, 240 × 120 inside: 9 pieces of table.
    const ring = frame(40, 60, 400, 300, 60);
    expect(inside(look(cv, [ring]).smooth, 220, 180)).toBe(true);
    // The same place, a plain lid with the table's brightness and another tint: even if every pixel of it passed for table.
    const lid: Thing = { ...rect(100, 120, 340, 240), rgb: [196, 192, 192] };
    const { img, allowed } = look(cv, [ring, lid]);
    const all = smoothTable(
      cv,
      img,
      allowed,
      (p) => !ring.has(p % W, Math.floor(p / W)),
      () => false,
      PIECE_PX,
    )!;
    expect(inside(all, 20, 20)).toBe(true);
    expect(inside(all, 220, 180)).toBe(false);
    // Two pieces of table shut in by the frame: too small to say.
    const tight = frame(40, 60, 230, 250, 60);
    expect(inside(look(cv, [tight]).smooth, 135, 155)).toBe(false);
  });

  it('a grainy surface has no smooth table', async () => {
    const cv = await getCv();
    const img = asSmall(drawTable([], { width: W, height: H, noise: 24 }));
    const got = smoothTable(
      cv,
      img,
      new Uint8Array(W * H).fill(1),
      () => true,
      () => false,
      PIECE_PX,
    );
    expect(got?.share ?? 0).toBeLessThan(0.1);
  });
});

describe('markBuilt: a built area leaves the open table inside it free', () => {
  it('marks a frame, not the table in it or the loose pieces there; a small gap is marked', async () => {
    const cv = await getCv();
    const ring = frame(40, 60, 400, 300, 60);
    const loose = small([200, 180]);
    const { smooth } = look(cv, [ring, loose]);
    const mask = new Uint8Array(W * H);
    markBuilt(cv, mask, corners(40, 60, 399, 299), smooth.table, W, H, PIECE_PX);
    const at = (x: number, y: number) => mask[y * W + x];
    expect(at(70, 180), 'the frame').toBe(1);
    expect(at(220, 80), 'the frame').toBe(1);
    expect(at(300, 180), 'open table in it').toBe(0);
    expect(at(200, 180), 'a loose piece in it').toBe(0);
    expect(at(20, 20), 'outside').toBe(0);
    const tight = frame(40, 60, 230, 250, 60);
    const gap = new Uint8Array(W * H);
    markBuilt(cv, gap, corners(40, 60, 229, 249), look(cv, [tight]).smooth.table, W, H, PIECE_PX);
    expect(gap[155 * W + 135], 'a gap of about a piece').toBe(1);
  });
});

describe('tableFlow and closedAreas: what the table cannot flow into', () => {
  it('finds a busy piece and two touching ones, not a strip or a bigger thing', async () => {
    const cv = await getCv();
    const busy = (x: number, y: number): Rgb => (((x >> 2) + (y >> 2)) % 2 ? [200, 170, 150] : [90, 110, 140]);
    const one = small([90, 90], busy);
    const pair = [small([90, 250], busy), small([90 + 2 * HALF + 1, 250], busy)];
    const strip: Thing = { ...rect(200, 60, 206, 330), rgb: [90, 80, 80] };
    const big: Thing = { ...rect(250, 40, 460, 330), rgb: busy };
    const things = [one, ...pair, strip, big];
    const { img, allowed, smooth } = look(cv, things);
    const { table, relief } = pieceSurfaces(img, { allowed, smooth, taken: new Uint8Array(W * H), piecePx: PIECE_PX });
    const never = () => false;
    const flow = tableFlow(W, H, table, never, relief);
    expect(flow[20 * W + 20], 'open table').toBe(1);
    expect(flow[90 * W + 90], 'the middle of a piece').toBe(0);
    const areas = closedAreas(cv, W, H, flow, never, PIECE_PX);
    expect(areas).toHaveLength(2);
    expect(overlap(areas[0]!, one).of).toBeGreaterThan(0.85);
    expect(areas[1]!.length / PIECE_PX).toBeGreaterThan(1.6);
    // What is blocked (a piece found already) is no closed area.
    const blocked = (p: number) => one.has(p % W, Math.floor(p / W));
    expect(closedAreas(cv, W, H, tableFlow(W, H, table, blocked, relief), blocked, PIECE_PX)).toHaveLength(1);
  });
});

describe('plainThings: a box or a sheet on the table', () => {
  const none = new Uint8Array(W * H);
  const at = (cv: Cv, things: Thing[], o: DrawOptions = {}, pieces = none) => {
    const { img, allowed, smooth } = look(cv, things, o);
    return plainThings(cv, img, smooth, allowed, pieces, PIECE_PX);
  };

  it('is found by its tint and its hard border; the bare table and a soft shine are not', async () => {
    const cv = await getCv();
    const box: Thing = { ...rect(150, 90, 360, 260), rgb: [196, 192, 194], shadow: { px: 3, dark: 0.7 } };
    const thing = at(cv, [box])!;
    expect(thing).not.toBeNull();
    expect(thing(250, 170)).toBeGreaterThan(0);
    expect(thing(60, 60)).toBe(0);
    expect(thing(W - 1, H - 1)).toBe(0);
    // Table shut in by a built frame has the table's colour.
    expect(at(cv, [frame(40, 60, 400, 300, 60)])).toBeNull();
    // A lamp: 20 % brighter and bluer, without a border.
    const lamp = (x: number, y: number): Rgb => {
      const g = Math.exp(-((x - 240) ** 2 + (y - 180) ** 2) / (2 * 60 * 60));
      return [1 + 0.1 * g, 1 + 0.17 * g, 1 + 0.24 * g];
    };
    expect(at(cv, [], { light: lamp })).toBeNull();
  });

  it('is bigger than a piece, and its border can be seen', async () => {
    const cv = await getCv();
    const sheet = (hw: number, hh: number): Thing => ({ ...rect(240 - hw, 180 - hh, 240 + hw, 180 + hh), rgb: [196, 192, 194], shadow: { px: 3, dark: 0.7 } });
    expect(at(cv, [sheet(32, 32)]), 'as big as a piece').toBeNull();
    expect(at(cv, [sheet(48, 42)]), 'two and a half pieces').not.toBeNull();
    // Shut in by pieces all round: nothing to tell a sheet from a patch of light.
    const round = Uint8Array.from(none, (_, p) => {
      const x = Math.abs((p % W) - 240);
      const y = Math.abs(Math.floor(p / W) - 180);
      return x < 70 && y < 64 && !(x < 46 && y < 40) ? 1 : 0;
    });
    expect(at(cv, [sheet(48, 42)], {}, round)).toBeNull();
  });

  it('is still one thing with a piece lying on it, and works on an odd image size', async () => {
    const cv = await getCv();
    const box: Thing = { ...rect(150, 90, 360, 260), rgb: [196, 192, 194], shadow: { px: 3, dark: 0.7 } };
    const loose = small([250, 180], DARK);
    const pieces = Uint8Array.from(none, (_, p) => (loose.has(p % W, Math.floor(p / W)) ? 1 : 0));
    const thing = at(cv, [box, loose], {}, pieces)!;
    expect(thing(170, 110)).toBeGreaterThan(0);
    expect(thing(340, 240)).toBe(thing(170, 110));
    const img = asSmall(drawTable([box], { width: W - 1, height: H - 1, noise: 3 }));
    const allowed = new Uint8Array((W - 1) * (H - 1)).fill(1);
    const smooth = smoothTable(
      cv,
      img,
      allowed,
      (p) => !box.has(p % (W - 1), Math.floor(p / (W - 1))),
      () => false,
      PIECE_PX,
    )!;
    const odd = plainThings(cv, img, smooth, allowed, new Uint8Array(allowed.length), PIECE_PX)!;
    expect(odd(250, 170)).toBeGreaterThan(0);
    expect(odd(W - 2, H - 2)).toBe(0);
  });
});

describe('edges along an outline', () => {
  it('softShare: the share of it without an edge', async () => {
    const cv = await getCv();
    // A dark square; the outline is moved so that two of its sides lie on open table.
    const { smooth } = look(cv, [{ ...rect(150, 100, 250, 200), rgb: DARK }]);
    expect(softShare(corners(150, 100, 249, 199), smooth.range, W, H)).toBeLessThan(0.02);
    expect(softShare(corners(150, 100, 349, 299), smooth.range, W, H)).toBeCloseTo(0.75, 1);
    expect(softShare(corners(280, 100, 400, 200), smooth.range, W, H)).toBeGreaterThan(0.98);
  });

  it('near: a marked pixel within 3 px, also at the border', () => {
    const m = new Uint8Array(20 * 10);
    m[5 * 20 + 10] = 1;
    expect(near(m, 13, 5, 20, 10)).toBe(true);
    expect(near(m, 14.6, 5, 20, 10)).toBe(false);
    expect(near(m, 10, 2, 20, 10)).toBe(true);
    expect(near(m, 0, 0, 20, 10)).toBe(false);
    expect(near(m, 19, 9, 20, 10)).toBe(false);
  });

  it('solidMiddle: a piece has a thick middle, a letter or a ring of print has not', async () => {
    const cv = await getCv();
    const list = (t: Pick<Thing, 'has'>) => Array.from({ length: W * H }, (_, p) => p).filter((p) => t.has(p % W, Math.floor(p / W)));
    expect(solidMiddle(cv, list(small([200, 180])), W)).toBe(true);
    const letter = {
      has: (x: number, y: number) => rect(100, 100, 112, 220).has(x, y) || rect(100, 100, 180, 112).has(x, y) || rect(100, 154, 160, 166).has(x, y),
    };
    expect(solidMiddle(cv, list(letter), W)).toBe(false);
    // A closed ring counts with its inside (a piece whose edge alone was seen).
    expect(
      solidMiddle(
        cv,
        list({
          has: (x, y) => {
            const d = Math.hypot(x - 200, y - 180);
            return d > 24 && d < 28;
          },
        }),
        W,
      ),
    ).toBe(true);
  });
});

// ---- Whole drawn tables through the piece finder (4 px per mm: a piece is 72 px) ----------------------

const whole = (r: FindResult) => r.pieces.filter((p) => !p.flags.cut);
/** The points inside an outline (`alone`: of a single piece). */
const hits = (r: FindResult, at: Point[], alone = false) =>
  at.filter(([x, y]) => whole(r).some((p) => !(alone && p.flags.clump) && inOutline(p.outlineImg, x, y)));
/** Outlines without any of the points in them. */
const wrong = (r: FindResult, at: Point[]) =>
  whole(r)
    .filter((p) => !at.some(([x, y]) => inOutline(p.outlineImg, x, y)))
    .map((p) => measure(p.outlineImg));
/** The same picture without the second look, and with it. */
function both(cv: Cv, img: Parameters<typeof findOn>[1]): { before: FindResult; after: FindResult } {
  SEG.secondLook = false;
  const before = findOn(cv, img);
  SEG.secondLook = true;
  return { before, after: findOn(cv, img) };
}
const row = (n: number, x: number, y: number, dx: number, dy = 0): Point[] => Array.from({ length: n }, (_, i) => [x + i * dx, y + i * dy]);
/** Twelve dark pieces along the upper and lower edge. */
const AROUND: Point[] = [...row(6, 150, 130, 250), ...row(6, 150, 1070, 250)];
const dark = (at: Point[]) => at.map((p) => piece(p, DARK));

describe('the second look: pale pieces', () => {
  const PALE: Point[] = [0, 1, 2, 3].flatMap((i) => [0, 1, 2].map((j): Point => [220 + i * 170, 220 + j * 200]));
  const OTHER: Point[] = [0, 1].flatMap((i) => [0, 1, 2, 3].map((j): Point => [1020 + i * 200, 200 + j * 200]));

  it("finds the ones in the table's colour, each on its own", async () => {
    const cv = await getCv();
    const { before, after } = both(cv, drawTable([...PALE.map((p) => piece(p, PINK)), ...dark(OTHER)]));
    expect(hits(before, PALE).length).toBeLessThan(12);
    expect(hits(after, [...PALE, ...OTHER], true)).toHaveLength(20);
    expect(after.pieces).toHaveLength(20);
    expect(after.pieces.some((p) => p.byEdge)).toBe(true);
    for (const p of after.pieces) expect(measure(p.outlineImg).area).toBeGreaterThan(4000);
  });

  it('finds the ones whose edge is only clear on one side (light from there)', async () => {
    const cv = await getCv();
    const things = PALE.map((at) =>
      piece(at, [212, 194, 190], { rim: { px: 1.5, dark: (x, y) => (x - at[0] > y - at[1] ? 0.93 : 0.75) }, shadow: { px: 3, dark: 0.7 } }),
    );
    const img = drawTable([...things, ...dark(OTHER)]);
    const { before, after } = both(cv, img);
    expect(hits(before, PALE).length).toBeLessThan(10);
    expect(hits(after, [...PALE, ...OTHER], true)).toHaveLength(20);
  });

  it('keeps every piece the first look found, also with a faint edge all round', async () => {
    const cv = await getCv();
    const things = PALE.map((at) =>
      piece(at, [212, 194, 190], { rim: { px: 1.5, dark: (x, y) => (x - at[0] > y - at[1] ? 0.95 : 0.93) }, shadow: { px: 3, dark: 0.93 } }),
    );
    const { before, after } = both(cv, drawTable([...things, ...dark(OTHER)]));
    // By the outline's own middle: a faint edge can leave a notch in it that reaches the piece's.
    const there = (r: FindResult) => {
      const mids = whole(r).map((p) => measure(p.outlineImg));
      return [...PALE, ...OTHER].filter(([x, y]) => mids.some((m) => Math.hypot(m.x - x, m.y - y) < 8));
    };
    expect(there(before)).toHaveLength(20);
    expect(there(after)).toHaveLength(20);
    expect(after.pieces).toHaveLength(20);
  });

  it("finds the ones that are half the table's colour, and whole", async () => {
    const cv = await getCv();
    const at: Point[] = [0, 1, 2, 3].flatMap((i) => [0, 1, 2].map((j): Point => [220 + i * 170, 320 + j * 200]));
    const img = drawTable([...at.map((p) => piece(p, (x) => (x < p[0] ? DARK : PINK))), ...dark(AROUND)]);
    const { before, after } = both(cv, img);
    // Of six of them the first look sees the dark half only, an "object".
    expect(before.regions).toHaveLength(6);
    expect(hits(after, [...at, ...AROUND], true)).toHaveLength(24);
    for (const p of after.pieces) expect(measure(p.outlineImg).area).toBeGreaterThan(4500);
    expect(after.regions).toHaveLength(0);
    SEG.objectCovered = 2;
    expect(findOn(cv, img).regions, 'without the rule').toHaveLength(6);
  });

  it('can be left to the caller (a scan tries several scales first)', async () => {
    const cv = await getCv();
    const img = drawTable([...PALE.map((p) => piece(p, PINK)), ...dark(OTHER)]);
    const { before, after } = both(cv, img);
    const later = findOn(cv, img, { secondLater: true });
    expect(later.pieces).toEqual(before.pieces);
    // With it comes the check of the outlines, for the end of the scan (cv-outline-check.test.ts).
    const { check, ...found } = later.second!();
    expect(found).toEqual({ pieces: after.pieces, regions: after.regions });
    expect(check).toBeDefined();
    expect(after.second).toBeUndefined();
    expect(after.check).toBeUndefined();
  });
});

describe('the second look on random tables', () => {
  /** Per seed: pieces outlined one by one and found at least, false outlines at most (measured 2026-12-22, about 30 pieces each). */
  type Floor = [seed: number, single: number, found: number, falseMax: number];
  const check = (cv: Cv, floors: Floor[], make: (seed: number) => Drawn) => {
    for (const [seed, single, found, falseMax] of floors) {
      const { img, at } = make(seed);
      const { before, after } = both(cv, img);
      const lost = hits(before, at).filter((p) => !hits(after, [p]).length);
      expect(lost, `seed ${seed}: lost`).toEqual([]);
      expect(hits(after, at, true).length, `seed ${seed}: one by one`).toBeGreaterThanOrEqual(single);
      expect(hits(after, at).length, `seed ${seed}: found`).toBeGreaterThanOrEqual(found);
      expect(wrong(after, at).length, `seed ${seed}: false`).toBeLessThanOrEqual(falseMax);
      const twice = whole(after).flatMap((p, i) =>
        whole(after)
          .slice(i + 1)
          .filter((q) => outlineOverlap(p.outlineMm, q.outlineMm) >= 0.25),
      );
      expect(twice, `seed ${seed}: two outlines of one thing`).toHaveLength(0);
    }
  };

  it('loses nothing and finds nearly all pieces', async () => {
    // In 5, 12, 53 and 82 an earlier rule swapped half-pale pieces for one half of them.
    const floors: Floor[] = [
      [5, 28, 28, 0],
      [12, 30, 30, 1],
      [53, 31, 31, 0],
      [82, 27, 27, 1],
      [47, 31, 31, 0],
      [79, 24, 24, 0],
      [13, 29, 29, 0],
      [57, 30, 31, 0],
      [45, 31, 31, 0],
    ];
    check(await getCv(), floors, randomTable);
  }, 60_000);

  it('the same with joined pieces, many of them told apart', async () => {
    const floors: Floor[] = [
      [97, 26, 28, 0],
      [49, 21, 27, 0],
      [112, 22, 28, 0],
      [108, 22, 24, 0],
      [13, 21, 28, 0],
      [23, 25, 27, 0],
      [5, 23, 25, 0],
      [54, 21, 28, 0],
    ];
    check(await getCv(), floors, (seed) => randomTable(seed, true));
  }, 60_000);

  it('with a pattern on the table', async () => {
    const floors: Floor[] = [
      [13, 29, 29, 0],
      [14, 21, 24, 4],
      [16, 29, 29, 0],
      [36, 26, 27, 0],
      [56, 21, 22, 0],
      [58, 30, 30, 0],
      [66, 25, 25, 0],
      [73, 30, 31, 0],
      [76, 26, 28, 0],
      [91, 27, 28, 2],
      [93, 26, 26, 0],
      [96, 26, 31, 1],
    ];
    check(await getCv(), floors, patternedTable);
  }, 60_000);

  it('under hands and lamps', async () => {
    const floors: Floor[] = [
      [2, 25, 25, 1],
      [7, 26, 26, 3],
      [13, 23, 24, 0],
      [27, 21, 22, 1],
      [32, 24, 25, 4],
      [59, 25, 26, 0],
      [77, 25, 26, 2],
      [81, 27, 27, 3],
    ];
    check(await getCv(), floors, shadowsAndLamps);
  }, 60_000);
});

describe('the second look: shine and shadow', () => {
  const lamp = (x: number, y: number): Rgb => {
    const g = Math.exp(-((x - 780) ** 2 + (y - 600) ** 2) / (2 * 150 * 150));
    return [1 + 0.1 * g, 1 + 0.2 * g, 1 + 0.3 * g];
  };
  const IN: Point[] = [
    [700, 540],
    [880, 640],
    [760, 720],
    [600, 660],
  ];
  const COLOURS: Rgb[] = [DARK, [225, 220, 216], PINK, [150, 110, 90]];

  it("finds pale pieces in a lamp's spot, and opens a spot the colour test took for an object", async () => {
    const cv = await getCv();
    const img = drawTable([...IN.map((p, i) => piece(p, COLOURS[i]!)), ...dark(AROUND)], { light: lamp });
    const { before, after } = both(cv, img);
    expect(hits(before, IN)).toHaveLength(2);
    expect(hits(after, [...IN, ...AROUND], true)).toHaveLength(16);
    expect(after.pieces).toHaveLength(16);
    // Without the shine rule of M10 part 3 the spot is one big "object" with the four pieces in it.
    SEG.shine = false;
    const raw = both(cv, img);
    expect(hits(raw.before, IN)).toHaveLength(0);
    expect(raw.before.regions).toHaveLength(1);
    expect(hits(raw.after, [...IN, ...AROUND], true)).toHaveLength(16);
    expect(raw.after.regions).toHaveLength(0);
  });

  it("finds the pieces in a phone's shadow, and nothing along a hard one's edge", async () => {
    const cv = await getCv();
    const phone = (deep: number, soft: number) => {
      const s = (t: number) => 1 / (1 + Math.exp(-t / soft));
      return drawTable(
        ROWS.map((p, i) => piece(p, MIXED[i % 5]!)),
        { light: (x, y) => 1 - deep * s(x - 520) * s(1020 - x) * s(y - 180) * s(980 - y) },
      );
    };
    for (const [deep, soft] of [
      [0.35, 8],
      [0.5, 4],
    ] as Point[]) {
      const { before, after } = both(cv, phone(deep, soft));
      expect(hits(before, ROWS, true).length, `${deep}`).toBeLessThan(30);
      expect(hits(after, ROWS, true), `${deep}`).toHaveLength(35);
      expect(wrong(after, ROWS), `${deep}`).toHaveLength(0);
    }
  }, 30_000);

  it('takes a piece out of a patch of shade it was one outline with', async () => {
    const cv = await getCv();
    const at: Point = [780, 600];
    const shade = (x: number, y: number) => 1 - 0.2 * Math.min(1, 1.6 * Math.exp(-((x - 780) ** 2 + (y - 640) ** 2) / (2 * 60 * 60)));
    const { before, after } = both(cv, drawTable(dark([at, ...AROUND]), { light: shade }));
    const size = (r: FindResult) =>
      whole(r)
        .filter((p) => inOutline(p.outlineImg, ...at))
        .map((p) => measure(p.outlineImg).area);
    expect(size(before)[0]).toBeGreaterThan(15_000);
    expect(size(after)).toHaveLength(1);
    expect(size(after)[0]).toBeLessThan(6000);
    expect(hits(after, [at, ...AROUND], true)).toHaveLength(13);
  });

  it('tells two touching pieces in a patch of shade apart', async () => {
    const cv = await getCv();
    const at: Point[] = [
      [780, 600],
      [853, 600],
    ];
    for (const [deep, wide] of [
      [0.2, 60],
      [0.16, 80],
    ] as Point[]) {
      const shade = (x: number, y: number) => 1 - deep * Math.min(1, 1.6 * Math.exp(-((x - 815) ** 2 + (y - 640) ** 2) / (2 * wide * wide)));
      const { before, after } = both(cv, drawTable(dark([...at, ...AROUND]), { light: shade }));
      // One outline with the shade in it, or no piece at all.
      expect(hits(before, at, true), `${deep}`).toHaveLength(0);
      expect(hits(after, [...at, ...AROUND], true), `${deep}`).toHaveLength(14);
      expect(after.pieces, `${deep}`).toHaveLength(14);
      expect(after.regions, `${deep}`).toHaveLength(0);
    }
  });

  it('finds the pieces between a deep shadow and the dark floor', async () => {
    const cv = await getCv();
    const at: Point[] = [...row(3, 1360, 200, 0, 430), [1350, 420], [1350, 860]];
    const rest = AROUND.filter(([x]) => x < 1200);
    const floor: Thing = { ...rect(1480, 0, 1600, 1200), rgb: [70, 60, 55] };
    const { before, after } = both(cv, drawTable([floor, ...dark([...at, ...rest])], { light: (x) => 1 - 0.55 / (1 + Math.exp((1270 - x) / 15)) }));
    expect(hits(before, at)).toHaveLength(0);
    expect(hits(after, [...at, ...rest], true)).toHaveLength(at.length + rest.length);
    expect(after.regions.length).toBeLessThan(before.regions.length);
  });
});

describe('the second look: what is no piece', () => {
  it('finds loose pieces on the open table inside a built frame', async () => {
    const cv = await getCv();
    const print = (x: number, y: number): Rgb => {
      const a = Math.sin(x / 7) * Math.cos(y / 9) + Math.sin((x + y) / 13);
      return [110 + 60 * a, 95 + 45 * a, 105 - 40 * a];
    };
    const out = rect(420, 260, 1180, 940);
    const hole = rect(570, 410, 1030, 790);
    const built: Thing = { has: (x, y) => out.has(x, y) && !hole.has(x, y), box: out.box, rgb: print, rim: { px: 2, dark: 0.7 }, shadow: { px: 3, dark: 0.7 } };
    const inside: Point[] = [
      [680, 520],
      [900, 520],
      [790, 680],
    ];
    const outside: Point[] = [...row(4, 150, 200, 0, 270), ...row(3, 400, 1080, 300), [1350, 200], [1350, 500]];
    const img = drawTable([built, ...inside.map((p, i) => piece(p, i ? DARK : PINK)), ...dark(outside)]);
    const { before, after } = both(cv, img);
    expect(before.regions.map((r) => r.kind)).toEqual(['assembled']);
    expect(hits(before, inside)).toHaveLength(2);
    expect(hits(after, [...inside, ...outside], true)).toHaveLength(12);
    expect(after.pieces).toHaveLength(12);
    expect(after.regions.map((r) => r.kind)).toEqual(['assembled']);
    SURF.tableMin = 1000;
    expect(hits(findOn(cv, img), inside), 'without the rule').toHaveLength(2);
  });

  it('a built part is no patch of light: it has an edge along most of its border, or is far bigger', async () => {
    const cv = await getCv();
    const print = (x: number, y: number): Rgb => {
      const a = Math.sin(x / 7) * Math.cos(y / 9) + Math.sin((x + y) / 13);
      return [110 + 60 * a, 95 + 45 * a, 105 - 40 * a];
    };
    const ring = (o: [number, number, number, number], i: [number, number, number, number]): Pick<Thing, 'has' | 'box'> => {
      const out = rect(...o);
      const hole = rect(...i);
      return { has: (x, y) => out.has(x, y) && !hole.has(x, y), box: out.box };
    };
    const loose: Point[] = [...row(4, 150, 160, 0, 290), ...row(3, 400, 1090, 300), [1400, 200], [1400, 500], [1400, 800], [760, 560], [860, 640]];
    const small: Thing = { ...ring([540, 350, 1060, 850], [690, 490, 930, 710]), rgb: print, rim: { px: 2, dark: 0.7 }, shadow: { px: 3, dark: 0.7 } };
    // Its lower side runs out into the table's colour.
    const fading = (x: number, y: number): Rgb => {
      const k = Math.min(1, Math.max(0, (y - 860) / 80));
      const a = print(x, y);
      return [0, 1, 2].map((c) => a[c]! * (1 - k) + TABLE[c]! * k) as Rgb;
    };
    const large: Thing = { ...ring([420, 260, 1180, 940], [570, 410, 1030, 760]), rgb: fading };
    for (const [built, without] of [
      [small, { softArea: 0 }],
      [large, { softAreaMax: 1e9 }],
    ] as const) {
      const img = drawTable([built, ...dark(loose)]);
      const r = findOn(cv, img);
      expect(hits(r, loose, true)).toHaveLength(12);
      expect(r.pieces).toHaveLength(12);
      expect(r.regions.map((g) => g.kind)).toEqual(['assembled']);
      Object.assign(SEG, without);
      expect(findOn(cv, img).regions, `without ${Object.keys(without)[0]}`).toHaveLength(0);
      Object.assign(SEG, SEG0);
    }
  });

  it('counts no letters on a box, but the pieces in a tray', async () => {
    const cv = await getCv();
    const box: Thing = { ...rect(200, 200, 760, 620), rgb: [232, 230, 226], rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
    const letter = (x: number, y: number): Thing => {
      const bars = [rect(x, y, x + 16, y + 110), rect(x, y, x + 80, y + 16), rect(x, y + 48, x + 60, y + 64)];
      return { has: (a, b) => bars.some((q) => q.has(a, b)), box: [x - 5, y - 5, x + 90, y + 120], rgb: [60, 60, 70] };
    };
    const loose: Point[] = [...row(2, 1000, 250, 250), ...row(2, 1000, 500, 250), ...row(4, 300, 850, 300)];
    const { before, after } = both(cv, drawTable([box, letter(260, 260), letter(380, 260), ...dark(loose)]));
    expect(wrong(before, loose).length).toBeGreaterThan(1);
    expect(after.pieces).toHaveLength(8);
    expect(hits(after, loose, true)).toHaveLength(8);
    const inTray: Point[] = [...row(2, 300, 300, 150), [600, 320], [320, 480], [520, 490]];
    const lid = both(cv, drawTable([box, ...dark([...inTray, ...loose])]));
    expect(hits(lid.after, [...inTray, ...loose], true)).toHaveLength(13);
    // Three printed pieces among six letters don't make it a tray: the letters still go.
    const wide: Thing = { ...box, ...rect(200, 200, 860, 720) };
    const logo = row(3, 300, 560, 130);
    const title = row(6, 240, 250, 100);
    const beside: Point[] = [...row(2, 1050, 250, 250), ...row(2, 1050, 500, 250), ...row(4, 300, 930, 300)];
    const front = [wide, ...title.map(([x, y]) => letter(x, y)), ...logo.map((p): Thing => ({ ...pieceShape(p, 34), rgb: DARK }))];
    const cover = both(cv, drawTable([...front, ...dark(beside)]));
    expect(wrong(cover.before, [...beside, ...logo])).toHaveLength(6);
    expect(wrong(cover.after, [...beside, ...logo])).toHaveLength(0);
    expect(hits(cover.after, beside, true)).toHaveLength(8);
  });

  it('counts touching pieces in a tray with single ones beside them', async () => {
    const cv = await getCv();
    for (const [name, { img, at }] of [
      ['a white lid', tray([760, 620], [232, 230, 226], 2, 4, { seed: 25 })],
      ['a bigger one', tray([960, 760], [232, 230, 226], 2, 4, { seed: 121 })],
      ['grey paper with pale pieces', tray([760, 620], [206, 204, 202], 3, 2, { pale: true, seed: 44 })],
      ['brown card with pale pieces', tray([960, 760], [165, 150, 135], 3, 2, { pale: true, seed: 164 })],
    ] as Array<[string, Drawn]>) {
      const { before, after } = both(cv, img);
      expect(
        hits(before, at).filter((p) => !hits(after, [p]).length),
        name,
      ).toEqual([]);
      expect(hits(after, at).length, name).toBeGreaterThanOrEqual(at.length - 2);
    }
  }, 30_000);
});
