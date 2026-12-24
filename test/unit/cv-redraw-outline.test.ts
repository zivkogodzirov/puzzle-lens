/**
 * Outlines drawn anew (M10 part 8, src/cv/redrawOutline.ts): on drawn tables, whose true outlines are known. How they become the pieces'
 * outlines: src/cv/pieceFinder.ts `redrawn`. On the owner's photos: cv-real-counts.test.ts (on their Mac only).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHECK,
  checkMaps,
  judgeOne,
  judgeOutlines,
  label,
  measureOutlines,
  shrunk,
  tableColour,
  type CheckMaps,
  type Outlined,
} from '../../src/cv/outlineCheck';
import { learnColours, minCut, REDRAW, redrawOutline, type DrawMaps, type Shape } from '../../src/cv/redrawOutline';
import { SEG } from '../../src/cv/pieceFinder';
import { cvCounters } from '../../src/cv/scope';
import { pieceSurfaces, smoothTable, tableFlow } from '../../src/cv/surfaces';
import type { Vec2 } from '../../src/project/types';
import { getCv, type Cv } from '../helpers/cv';
import { rng } from '../helpers/images';
import {
  asSmall,
  DARK,
  drawTable,
  inOutline,
  outlineOf,
  piece,
  pieceShape,
  ROWS,
  secondLookOn,
  type DrawOptions,
  type Point,
  type Rgb,
  type Thing,
} from '../helpers/drawnTable';

afterEach(() => expect(cvCounters.liveScoped).toBe(0));

describe('minCut: the cheapest border between piece and table', () => {
  /** What a choice of pixels costs. */
  const costOf = (w: number, h: number, u: Float32Array, right: Float32Array, down: Float32Array, is: (q: number) => boolean): number => {
    let c = 0;
    for (let q = 0; q < w * h; q++) {
      c += is(q) ? Math.max(0, -u[q]!) : Math.max(0, u[q]!);
      if (q % w < w - 1 && is(q) !== is(q + 1)) c += right[q]!;
      if (q + w < w * h && is(q) !== is(q + w)) c += down[q]!;
    }
    return c;
  };

  it('costs as little as the best of all possible choices', () => {
    const r = rng(8);
    for (let round = 0; round < 60; round++) {
      const [w, h] = round % 2 ? [4, 3] : [3, 4];
      const n = w * h;
      const some = (k: number) => Float32Array.from({ length: n }, () => Math.round(k * r() * 100) / 100);
      const u = Float32Array.from({ length: n }, () => Math.round((r() - 0.5) * 600) / 100);
      if (round % 3 === 0) u[Math.floor(r() * n)] = 1e6;
      if (round % 3 === 0) u[Math.floor(r() * n)] = -1e6;
      const [right, down] = [some(3), some(3)];
      let best = Infinity;
      for (let set = 0; set < 1 << n; set++)
        best = Math.min(
          best,
          costOf(w, h, u, right, down, (q) => ((set >> q) & 1) === 1),
        );
      const cut = minCut(w, h, u, right, down);
      expect(costOf(w, h, u, right, down, (q) => cut[q] === 1)).toBeCloseTo(best, 2);
    }
  });

  it('ends on a big grid of random costs, and with nothing to say', () => {
    const r = rng(9);
    const [w, h] = [150, 140];
    const some = (k: number) => Float32Array.from({ length: w * h }, () => k * r());
    const cut = minCut(
      w,
      h,
      some(6).map((v) => v - 3),
      some(3),
      some(3),
    );
    expect(cut).toHaveLength(w * h);
    expect(minCut(5, 5, new Float32Array(25), new Float32Array(25), new Float32Array(25))).toEqual(new Uint8Array(25));
  });
});

/** A drawn piece's side (px), and its area. */
const SIDE = 72;
const AREA = 5450;
const SKY: Rgb = [216, 205, 206];
const BROWN: Rgb = [150, 110, 90];
const COLOURS: Rgb[] = [DARK, BROWN, [90, 130, 80], [120, 140, 165], SKY];
const SIZE = { width: 1130, height: 950 };
const AT = ROWS.filter(([x, y]) => x < 1060 && y < 890);

const points = (o: number[]): Vec2[] => Array.from({ length: o.length / 2 }, (_, i) => [o[2 * i]!, o[2 * i + 1]!]);

/** The maps of a drawn table as the second look has them, with these outlines on it. */
function mapsOf(cv: Cv, things: Thing[], outlines: Vec2[][], o: DrawOptions = {}): { m: DrawMaps; maps: CheckMaps } {
  const img = asSmall(drawTable(things, { ...SIZE, ...o }));
  const { width, height, rgb } = img;
  const allowed = new Uint8Array(width * height).fill(1);
  const own = label(outlines, width, height);
  const onThing = (p: number) => things.some((t) => t.has(p % width, Math.floor(p / width)));
  const smooth = smoothTable(
    cv,
    img,
    allowed,
    (p) => !onThing(p),
    () => false,
    AREA,
  )!;
  const taken = Uint8Array.from(own, (v) => (v ? 1 : 0));
  const { table, relief } = pieceSurfaces(img, { allowed, smooth, taken, piecePx: AREA });
  const flow = tableFlow(width, height, table, (p) => taken[p] === 1, relief);
  const maps = checkMaps({ width, height, rgb, range: smooth.range, table, flow, allowed }, SIDE);
  const near = tableColour(
    maps,
    label(
      outlines.map((q) => shrunk(q, maps.k)),
      maps.w,
      maps.h,
    ),
    SIDE / maps.k,
  );
  const tableAt = (x: number, y: number, out: number[]) => near((x + 0.5) / maps.k - 0.5, (y + 0.5) / maps.k - 0.5, out);
  return { m: { width, height, rgb, allowed, flow, own, tableAt }, maps };
}

/** How well a shape fits what is true there: the share of both together that is in both. */
function fit(s: Shape, has: (x: number, y: number) => boolean): number {
  let [both, any] = [0, 0];
  for (let y = 0; y < s.h; y++)
    for (let x = 0; x < s.w; x++) {
      const a = s.roi[y * s.w + x] === 255;
      const b = has(s.x0 + x, s.y0 + y);
      if (a && b) both++;
      if (a || b) any++;
    }
  return both / any;
}

/** All but the last piece have their true outline; the last one's is `wrong`. Drawn anew: */
function redraw(cv: Cv, things: Thing[], wrong: number[], o: DrawOptions = {}, right = things.length - 1): ReturnType<typeof redrawOutline> {
  const outlines = [...things.slice(0, -1).map((t) => points(outlineOf(cv, t))), points(wrong)];
  const { m } = mapsOf(cv, things, outlines, o);
  const colours = learnColours(
    m,
    outlines,
    Array.from({ length: right }, (_, i) => i),
    SIDE,
  );
  return redrawOutline(m, colours, outlines[outlines.length - 1]!, outlines.length, SIDE);
}

describe('redrawOutline: a doubtful outline drawn anew', () => {
  const others = AT.slice(0, 15).map((p, i) => piece(p, COLOURS[i % 5]!));
  const spot = AT[16]!;
  const [cx, cy] = spot;
  const shape = pieceShape(spot);

  it('gets back a knob, a half or a corner that it missed', async () => {
    const cv = await getCv();
    for (const [name, keep] of [
      ['a knob', (x: number) => x < cx + 34],
      ['a half', (x: number) => x < cx],
      ['a corner', (x: number, y: number) => x - cx + y - cy < 26],
    ] as Array<[string, (x: number, y: number) => boolean]>)
      for (const rgb of COLOURS) {
        const drawn = redraw(cv, [...others, piece(spot, rgb)], outlineOf(cv, shape, keep))!;
        expect(fit(drawn.first, shape.has), `${name}, ${rgb}`).toBeGreaterThan(0.93);
        expect(drawn.more, `${name}, ${rgb}`).toBeNull();
      }
  }, 30_000);

  it('takes in a part with a print of its own that hardly differs from the table, but not the shadow beside the piece', async () => {
    const cv = await getCv();
    const strip = (_x: number, y: number) => y > cy + 14;
    const knob = (x: number) => x > cx + 32;
    // The table is about 201, 190, 180.
    for (const [name, rgb, is] of [
      ['a yellowish knob', [208, 194, 159], knob],
      ['a rose strip', [208, 176, 170], strip],
      ['a grey strip', [173, 166, 165], strip],
    ] as Array<[string, Rgb, (x: number, y: number) => boolean]>)
      for (const px of [3, 9]) {
        const more = { shadow: { px, dark: 0.75 } };
        const things = [...others.map((t) => ({ ...t, ...more })), piece(spot, (x, y) => (is(x, y) ? rgb : DARK), more)];
        const drawn = redraw(
          cv,
          things,
          outlineOf(cv, shape, (x, y) => !is(x, y)),
        )!;
        expect(fit(drawn.first, shape.has), name).toBeLessThan(0.9);
        expect(fit(drawn.more!, shape.has), name).toBeGreaterThan(0.94);
      }
  }, 30_000);

  it('leaves out print that has the table’s colour, rather than guess', async () => {
    const cv = await getCv();
    const more = { shadow: { px: 9, dark: 0.75 } };
    const things = [...others.map((t) => ({ ...t, ...more })), piece(spot, (x) => (x > cx + 32 ? [201, 190, 180] : DARK), more)];
    const keep = (x: number, y: number) => shape.has(x, y) && x < cx + 32;
    const drawn = redraw(
      cv,
      things,
      outlineOf(cv, shape, (x) => x < cx + 32),
    )!;
    expect(fit(drawn.first, keep)).toBeGreaterThan(0.95);
    expect(drawn.more).toBeNull();
  });

  it('lets go of a scratch or some shine, and leaves the pieces next to it alone', async () => {
    const cv = await getCv();
    const lobe = {
      has: (x: number, y: number) => shape.has(x, y) || Math.hypot(x - cx + 30, y - cy - 48) < 22,
      box: [cx - 80, cy - 60, cx + 80, cy + 90],
    } as Pick<Thing, 'has' | 'box'>;
    expect(fit(redraw(cv, [...others, piece(spot, DARK)], outlineOf(cv, lobe))!.first, shape.has)).toBeGreaterThan(0.93);
    // A neighbour of the same colour, 3 px away from the knob (which reaches 56 px to the right), and one that touches it.
    for (const gap of [3, 0]) {
      const close: Point = [cx + 56 + gap + 36, cy];
      const drawn = redraw(
        cv,
        [...others, piece(close, DARK), piece(spot, DARK)],
        outlineOf(cv, shape, (x) => x < cx + 20),
      )!;
      expect(fit(drawn.first, shape.has), `${gap} px`).toBeGreaterThan(0.93);
    }
  });

  it('keeps the middle of the piece when no other piece in the photo has its colour', async () => {
    const cv = await getCv();
    const dark = others.map((t, i) => piece(AT[i]!, i % 2 ? DARK : BROWN, { shadow: { px: 6, dark: 0.75 } }) ?? t);
    const drawn = redraw(
      cv,
      [...dark, piece(spot, SKY, { shadow: { px: 6, dark: 0.75 } })],
      outlineOf(cv, shape, (x) => x < cx + 30),
    )!;
    expect(fit(drawn.more ?? drawn.first, shape.has)).toBeGreaterThan(0.85);
  });

  it('says nothing about an outline too thin to be sure of any of it', async () => {
    const cv = await getCv();
    const sliver = [cx - 30, cy - 2, cx + 30, cy - 2, cx + 30, cy + 2, cx - 30, cy + 2];
    expect(redraw(cv, [...others, piece(spot, DARK)], sliver)?.first.area ?? 0).toBeLessThan(2 * AREA);
  });
});

describe('the finder: a piece with a "?" gets its true outline', () => {
  /** The share of the true outline and the found one together that is in both. */
  const same = (a: number[], has: (x: number, y: number) => boolean, [x0, y0, x1, y1]: Thing['box']): number => {
    let [both, any] = [0, 0];
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const p = inOutline(a, x + 0.5, y + 0.5);
        const q = has(x, y);
        if (p && q) both++;
        if (p || q) any++;
      }
    return both / any;
  };
  const spot = AT[8]!;
  // A brown piece whose lower left corner is white.
  const twoTone = (x: number, y: number): Rgb => (x < spot[0] - 6 && y > spot[1] + 4 ? [236, 232, 228] : BROWN);
  const table = (n: number, shadow: number) =>
    AT.slice(0, n).map((p, i) => piece(p, i === 8 ? twoTone : COLOURS[i % 5]!, { shadow: { px: shadow, dark: 0.75 } }));
  const look = (cv: Cv, things: Thing[], seed = 3) => {
    const r = secondLookOn(cv, drawTable(things, { ...SIZE, seed }));
    const doubt = r.check!.doubtful(r.pieces, SIDE);
    const i = r.pieces.findIndex((p) => inOutline(p.outlineImg, ...spot));
    return { r, p: r.pieces[i]!, doubt: doubt[i] };
  };

  it('and no "?" any more; every other outline stays as it was', async () => {
    const cv = await getCv();
    for (const shadow of [3, 9]) {
      const { r, p, doubt } = look(cv, table(20, shadow));
      expect(p.redrawn).toBeDefined();
      expect(doubt).toBe(false);
      expect(same(p.outlineImg, pieceShape(spot).has, pieceShape(spot).box)).toBeGreaterThan(0.9);
      expect(r.pieces).toHaveLength(20);
      // Without it (too few pieces to learn from) the outline misses the white corner, and all others are the same.
      const learn = REDRAW.learn;
      REDRAW.learn = 99;
      const was = look(cv, table(20, shadow));
      REDRAW.learn = learn;
      expect(was.doubt).toBe(true);
      expect(was.p.redrawn).toBeUndefined();
      expect(p.redrawn!.outlineImg).toEqual(was.p.outlineImg);
      expect(same(was.p.outlineImg, pieceShape(spot).has, pieceShape(spot).box)).toBeLessThan(0.82);
      const had = was.r.check!.doubtful(was.r.pieces, SIDE);
      r.pieces.forEach((q, i) => {
        if (q.redrawn) expect(had[i]).toBe(true);
        else expect(q.outlineImg).toEqual(was.r.pieces[i]!.outlineImg);
      });
    }
  }, 30_000);

  it('or keeps the outline it had, when the new one is still doubted or lacks much of the old one', async () => {
    const cv = await getCv();
    // On this table the new outline is no good either.
    const things = table(20, 9);
    const { p, doubt } = look(cv, things, 7);
    expect(doubt).toBe(true);
    expect(p.redrawn).toBeUndefined();
    const keep = SEG.redrawKeep;
    SEG.redrawKeep = 1.01;
    const none = look(cv, things);
    SEG.redrawKeep = keep;
    expect(none.p.redrawn).toBeUndefined();
    const learn = REDRAW.learn;
    REDRAW.learn = 99;
    expect(p.outlineImg).toEqual(look(cv, things, 7).p.outlineImg);
    expect(none.p.outlineImg).toEqual(look(cv, things).p.outlineImg);
    REDRAW.learn = learn;
  }, 30_000);

  it('no more of them than there is time for', async () => {
    const cv = await getCv();
    // Three pieces with a white corner.
    const white = (i: number) => (x: number, y: number) => (x < AT[i]![0] - 6 && y > AT[i]![1] + 4 ? ([236, 232, 228] as Rgb) : BROWN);
    const things = AT.map((p, i) => piece(p, i === 7 || i === 8 || i === 12 ? white(i) : COLOURS[i % 4]!, { shadow: { px: 3, dark: 0.75 } }));
    const drawnAnew = () => secondLookOn(cv, drawTable(things, { ...SIZE, seed: 3 })).pieces.filter((p) => p.redrawn).length;
    expect(drawnAnew()).toBeGreaterThan(1);
    const work = REDRAW.work;
    REDRAW.work = 1;
    expect(drawnAnew()).toBe(1);
    REDRAW.work = work;
  }, 30_000);

  it('only when there are enough right outlines to learn from', async () => {
    const cv = await getCv();
    const { p, doubt } = look(cv, table(REDRAW.learn, 3));
    expect(p.redrawn).toBeUndefined();
    expect(doubt).toBe(true);
  });
});

describe('the check of one outline alone (judgeOne)', () => {
  const things = AT.map((p, i) => piece(p, COLOURS[i % 5]!, { shadow: { px: 6, dark: 0.75 } }));
  /** Every third outline misses its right half, every seventh its knob. */
  const outlines = (cv: Cv) => things.map((t, i) => points(outlineOf(cv, t, (x) => (i % 3 === 1 ? x < AT[i]![0] : i % 7 === 2 ? x < AT[i]![0] + 34 : true))));
  const asked = (all: Vec2[][], more: (i: number) => Partial<Outlined> = () => ({})): Outlined[] =>
    all.map((outline, i) => ({ outline, single: true, pale: i % 5 === 4, ...more(i) }));

  it('says the same as the check of all of them, also of pieces close to each other', async () => {
    const cv = await getCv();
    // Every second piece moved up to 8 px beside the one before it.
    const near = AT.map((p, i): Point => (i % 2 ? [AT[i - 1]![0] + 56 + 8 + 36, AT[i - 1]![1]] : p)).filter(([x]) => x < 1080);
    const close = near.map((p, i) => piece(p, COLOURS[i % 5]!, { shadow: { px: 6, dark: 0.75 } }));
    const all = close.map((t, i) => points(outlineOf(cv, t, (x) => (i % 3 === 1 ? x < near[i]![0] : i % 7 === 2 ? x < near[i]![0] + 34 : true))));
    const { maps } = mapsOf(cv, close, all);
    const { doubt, limit } = judgeOutlines(maps, asked(all), SIDE);
    expect(doubt.filter((d) => d === true).length).toBeGreaterThanOrEqual(5);
    expect(doubt.filter((d) => d === false).length).toBeGreaterThanOrEqual(8);
    expect(all.map((_, i) => judgeOne(maps, all, i, i % 5 === 4, SIDE, limit))).toEqual(doubt);
    // With any other limit, too.
    const ms = measureOutlines(maps, all, SIDE);
    for (let l = 0.05; l < 0.6; l += 0.05)
      expect(
        all.map((_, i) => judgeOne(maps, all, i, true, SIDE, l)),
        l.toFixed(2),
      ).toEqual(ms.map((v) => (v.beside >= CHECK.beside ? null : v.reach >= l)));
  }, 30_000);

  it('what is usual in the photo stays the same when wrong outlines become right ones', async () => {
    const cv = await getCv();
    // Shadows of 4 to 14 px: what reaches out from a right outline is never the same.
    const long = AT.map((p, i) => piece(p, COLOURS[i % 5]!, { shadow: { px: 4 + 2 * (i % 6), dark: 0.6 } }));
    const { check: made, pieces } = secondLookOn(cv, drawTable(long, SIZE));
    const [check, before1] = [made!, pieces[0]!];
    const ask = (all: Vec2[][], redrawn: (i: number) => boolean = () => false) =>
      check.doubtful(
        all.map((o, i) => ({ outlineImg: o.flat(), flags: i % 5 === 4 ? { weak: true } : {}, redrawn: redrawn(i) ? before1 : undefined })),
        SIDE,
      );
    const before = ask(outlines(cv));
    expect(before.filter((d) => d === true)).toHaveLength(7);
    const right = long.map((t) => points(outlineOf(cv, t)));
    expect(ask(right, (i) => before[i] === true)).toEqual(AT.map(() => false));
    // Else the ones with the longest shadows would get a "?" now, because others lost theirs.
    expect(ask(right)).toContain(true);
  });

  it('a photo’s check can be asked again, also with outlines that changed since', async () => {
    const cv = await getCv();
    const r = secondLookOn(
      cv,
      drawTable(
        AT.map((p, k) => piece(p, COLOURS[k % 5]!, { shadow: { px: 2, dark: 0.75 } })),
        SIZE,
      ),
    );
    const check = r.check!;
    const first = check.doubtful(r.pieces, SIDE);
    expect(first).toEqual(AT.map(() => false));
    // The same with a size of a piece that is a little different, and with one that is very different.
    expect(check.doubtful(r.pieces, SIDE * 1.02)).toEqual(first);
    expect(check.doubtful(r.pieces, SIDE * 1.1)).toEqual(first);
    // One outline is replaced by its left half, one is known to touch another piece, one was judged already.
    const now = r.pieces.map((p, i) => {
      if (i === 5) return { ...p, flags: { ...p.flags, clump: true } };
      if (i === 6) return { ...p, flags: { ...p.flags, checked: true } };
      if (i !== 3) return p;
      const [cx, cy] = AT.find((q) => inOutline(p.outlineImg, ...q))!;
      return { ...p, outlineImg: outlineOf(cv, { ...pieceShape([cx, cy]), has: (x, y) => inOutline(p.outlineImg, x + 0.5, y + 0.5) }, (x) => x < cx) };
    });
    expect(check.doubtful(now, SIDE)).toEqual(first.map((d, i) => (i === 3 ? true : i === 5 || i === 6 ? null : d)));
    expect(check.doubtful(r.pieces, SIDE)).toEqual(first);
  });
});
