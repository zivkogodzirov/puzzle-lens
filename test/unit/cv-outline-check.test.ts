/**
 * Which outlines get a "?" (M10 part 5, src/cv/outlineCheck.ts), and which spots of known pieces are empty table: on drawn tables, whose
 * true outlines are known. In a whole scan: cv-scan-pale.test.ts. On the owner's photos: cv-real-counts.test.ts (on their Mac only).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { FoundPiece, OutlineCheck } from '../../src/cv/pieceFinder';
import { checkMaps, emptySpots, type CheckMaps } from '../../src/cv/outlineCheck';
import { cvCounters } from '../../src/cv/scope';
import type { Vec2 } from '../../src/project/types';
import { getCv, type Cv } from '../helpers/cv';
import {
  DARK,
  drawTable,
  outlineOf,
  piece,
  pieceShape,
  PINK,
  rect,
  ROWS,
  secondLookOn,
  shadowsAndLamps,
  TABLE,
  type Point,
  type Rgb,
  type Thing,
} from '../helpers/drawnTable';

afterEach(() => expect(cvCounters.liveScoped).toBe(0));

/** A drawn piece's side (px). */
const SIDE = 72;
/** Pale, but not the table's colour: 7 to 14 % off. (Of a piece with exactly its colour nobody can see that a part is missing.) */
const SKY: Rgb = [216, 205, 206];
/** As bright as the table: only the balance of its colours is off, by 8 %. */
const TINTED: Rgb = [209, 190, 172];
const COLOURS: Rgb[] = [DARK, [150, 110, 90], [225, 220, 216], SKY, TINTED];
const colour = (i: number) => i % COLOURS.length;
const isPale = (i: number) => colour(i) >= 3;

/** 20 pieces on a table of 1130 × 950 px. */
const SIZE = { width: 1130, height: 950 };
const AT = ROWS.filter(([x, y]) => x < 1060 && y < 890);

type Shape = Pick<Thing, 'has' | 'box'>;
const checkOn = (cv: Cv, things: Thing[]): OutlineCheck => {
  const { check } = secondLookOn(cv, drawTable(things, SIZE));
  expect(check).toBeDefined();
  return check!;
};
const as = (outlineImg: number[], flags: FoundPiece['flags'] = {}) => ({ outlineImg, flags });
const withoutKnob =
  ([cx]: Point) =>
  (x: number) =>
    x < cx + 36;
const leftHalf =
  ([cx]: Point) =>
  (x: number) =>
    x < cx;
/** A piece's shape and something that hangs on its left side. */
const plus = (p: Point, more: Shape): Shape => ({
  has: (x, y) => pieceShape(p).has(x, y) || more.has(x, y),
  box: [p[0] - 100, p[1] - 60, p[0] + 80, p[1] + 60],
});

describe('which outlines get a "?"', () => {
  it('one that misses a knob or a half, whatever the colour; none that is whole', async () => {
    const cv = await getCv();
    const check = checkOn(
      cv,
      AT.map((p, i) => piece(p, COLOURS[colour(i)]!)),
    );
    const flags = (i: number) => (isPale(i) ? { weak: true } : {});
    const whole = AT.map((p, i) => as(outlineOf(cv, pieceShape(p)), flags(i)));
    expect(check.doubtful(whole, SIDE)).toEqual(AT.map(() => false));
    for (const cut of [withoutKnob, leftHalf])
      for (let c = 0; c < COLOURS.length; c++) {
        const some = whole.map((o, i) => (colour(i) === c ? as(outlineOf(cv, pieceShape(AT[i]!), cut(AT[i]!)), flags(i)) : o));
        expect(check.doubtful(some, SIDE), `${cut.name}, colour ${c}`).toEqual(AT.map((_, i) => colour(i) === c));
      }
    // Too few outlines to tell what is usual in this photo.
    const noKnob = as(outlineOf(cv, pieceShape(AT[2]!), withoutKnob(AT[2]!)));
    expect(check.doubtful([whole[0]!, whole[1]!, noKnob], SIDE)).toEqual([false, false, true]);
    expect(check.doubtful([noKnob], SIDE)).toEqual([true]);
    expect(check.doubtful([], SIDE)).toEqual([]);
  }, 60_000);

  it('those known to be wrong are not asked again, and do not say what is usual in the photo (M10 part 6)', async () => {
    const cv = await getCv();
    const check = checkOn(
      cv,
      AT.map((p) => piece(p, DARK)),
    );
    // Most outlines are halves; the last one lacks its knob.
    const all = (flags: FoundPiece['flags']) =>
      AT.map((p, i) => {
        if (i === AT.length - 1) return as(outlineOf(cv, pieceShape(p), withoutKnob(p)));
        return i < 6 ? as(outlineOf(cv, pieceShape(p))) : as(outlineOf(cv, pieceShape(p), leftHalf(p)), flags);
      });
    const says = check.doubtful(all({ weak: true, checked: true }), SIDE);
    expect(says).toEqual(AT.map((_, i) => (i === AT.length - 1 ? true : i < 6 ? false : null)));
    // Asked with the others, so many halves would pass for what is usual.
    expect(check.doubtful(all({}), SIDE).at(-1)).toBe(false);
  }, 60_000);

  it('not for a long shadow, when all pieces have one', async () => {
    const cv = await getCv();
    const check = checkOn(
      cv,
      AT.map((p, i) => piece(p, COLOURS[colour(i)]!, { shadow: { px: 17, dark: 0.7 } })),
    );
    const flags = (i: number) => (isPale(i) ? { weak: true } : {});
    const whole = AT.map((p, i) => as(outlineOf(cv, pieceShape(p)), flags(i)));
    expect(check.doubtful(whole, SIDE)).toEqual(AT.map(() => false));
    for (let c = 0; c < COLOURS.length; c++) {
      const some = whole.map((o, i) => (colour(i) === c ? as(outlineOf(cv, pieceShape(AT[i]!), leftHalf(AT[i]!)), flags(i)) : o));
      expect(check.doubtful(some, SIDE), `colour ${c}`).toEqual(AT.map((_, i) => colour(i) === c));
    }
  }, 60_000);

  it('not for a long shadow either when there are only a few pieces', async () => {
    const cv = await getCv();
    // 3 mm long on two to four pieces; 2 mm on a single one, which can't be compared with others.
    for (const [n, px] of [
      [4, 12],
      [3, 12],
      [2, 12],
      [1, 8],
    ] as const) {
      const at = AT.filter((_, i) => i % 5 === 2).slice(0, n);
      const check = checkOn(
        cv,
        at.map((p, i) => piece(p, i % 2 ? SKY : DARK, { shadow: { px, dark: 0.7 } })),
      );
      const whole = at.map((p, i) => as(outlineOf(cv, pieceShape(p)), i % 2 ? { weak: true } : {}));
      expect(check.doubtful(whole, SIDE), `${n} pieces`).toEqual(at.map(() => false));
      const half = as(outlineOf(cv, pieceShape(at[0]!), leftHalf(at[0]!)));
      expect(check.doubtful([half, ...whole.slice(1)], SIDE), `${n} pieces, one half`).toEqual(at.map((_, i) => i === 0));
    }
    // Of two pieces with a short shadow, one without its knob: compared with the other one, not with itself.
    const two = [AT[5]!, AT[14]!];
    const check = checkOn(
      cv,
      two.map((p) => piece(p, DARK)),
    );
    const noKnob = as(outlineOf(cv, pieceShape(two[0]!), withoutKnob(two[0]!)));
    expect(check.doubtful([noKnob, as(outlineOf(cv, pieceShape(two[1]!)))], SIDE)).toEqual([true, false]);
  }, 60_000);

  it('all of them where most outlines are halves', async () => {
    const cv = await getCv();
    const check = checkOn(
      cv,
      AT.map((p, i) => piece(p, COLOURS[colour(i)]!)),
    );
    const halves = AT.map((p, i) => as(outlineOf(cv, pieceShape(p), i % 4 ? leftHalf(p) : undefined), isPale(i) ? { weak: true } : {}));
    expect(check.doubtful(halves, SIDE)).toEqual(AT.map((_, i) => i % 4 !== 0));
  }, 60_000);

  it('not for a scratch or a spot on the table beside it', async () => {
    const cv = await getCv();
    // A scratch 1 mm wide that runs into every third piece, a spot at its lower side.
    const marks = AT.filter((_, i) => i % 3 === 0).flatMap(([x, y]): Thing[] => [
      { ...rect(x - 100, y - 2, x, y + 2), rgb: [120, 110, 100] },
      { ...rect(x - 5, y + 30, x + 5, y + 46), rgb: [120, 110, 100] },
    ]);
    const check = checkOn(cv, [...marks, ...AT.map((p) => piece(p, DARK))]);
    const whole = AT.map((p) => as(outlineOf(cv, pieceShape(p))));
    expect(check.doubtful(whole, SIDE)).toEqual(AT.map(() => false));
  }, 60_000);

  it('one that runs out over the table, or follows a scratch', async () => {
    const cv = await getCv();
    const check = checkOn(
      cv,
      AT.map((p) => piece(p, DARK)),
    );
    const third = (more: (p: Point) => Shape) =>
      check.doubtful(
        AT.map((p, i) => as(outlineOf(cv, i % 3 ? pieceShape(p) : more(p)))),
        SIDE,
      );
    const every3rd = AT.map((_, i) => i % 3 === 0);
    expect(third((p) => plus(p, rect(p[0] - 60, p[1] - 30, p[0], p[1] + 30)))).toEqual(every3rd);
    expect(third((p) => plus(p, rect(p[0] - 66, p[1] - 2, p[0], p[1] + 2)))).toEqual(every3rd);
    // 1 mm too wide on a side is no reason to ask for another photo.
    expect(third((p) => plus(p, rect(p[0] - 40, p[1] - 30, p[0], p[1] + 30)))).toEqual(AT.map(() => false));
  }, 60_000);

  it('not for pale print that meets the table without a visible edge (the lamp’s side)', async () => {
    const cv = await getCv();
    // 5 % off the table's colour, with neither a cut line nor a shadow there.
    const pale: Rgb = [211, 200, 190];
    const check = checkOn(
      cv,
      AT.map((p) => ({ ...piece(p, (x) => (x < p[0] ? DARK : pale)), rim: { px: 1.5, dark: (x: number) => (x < p[0] ? 0.72 : 1) }, shadow: undefined })),
    );
    const whole = AT.map((p) => as(outlineOf(cv, pieceShape(p))));
    expect(check.doubtful(whole, SIDE)).toEqual(AT.map(() => false));
    // A pale piece, one half with the table's very colour: nothing is known to be wrong.
    const half = checkOn(
      cv,
      AT.map((p) => ({ ...piece(p, (x) => (x < p[0] ? SKY : TABLE)), rim: { px: 1.5, dark: (x: number) => (x < p[0] ? 0.72 : 1) }, shadow: undefined })),
    );
    expect(
      half.doubtful(
        AT.map((p) => as(outlineOf(cv, pieceShape(p)), { weak: true })),
        SIDE,
      ),
    ).toEqual(AT.map(() => false));
  }, 60_000);

  it('can’t be told for a piece on something else, nor for touching and cut ones, which leave their neighbours alone', async () => {
    const cv = await getCv();
    // Four pieces on a lid; a touching pair with a third piece 5 px from it; four pieces on the table.
    const onLid: Point[] = [
      [300, 300],
      [480, 300],
      [300, 480],
      [480, 480],
    ];
    const lid: Thing = { ...rect(200, 200, 600, 600), rgb: [150, 170, 200], rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
    const [a, b, near]: [Point, Point, Point] = [
      [800, 300],
      [873, 300],
      [800, 385],
    ];
    const free: Point[] = [
      [150, 800],
      [400, 820],
      [650, 790],
      [900, 810],
    ];
    const check = checkOn(cv, [lid, ...[...onLid, a, b, near, ...free].map((p) => piece(p, DARK))]);
    const outline = (p: Point) => as(outlineOf(cv, pieceShape(p)));
    const pair = outlineOf(cv, { has: (x, y) => pieceShape(a).has(x, y) || pieceShape(b).has(x, y), box: [740, 240, 960, 350] });
    for (const flags of [{ clump: true }, { cut: true }])
      expect(check.doubtful([...onLid.map(outline), as(pair, flags), outline(near), ...free.map(outline)], SIDE)).toEqual([
        ...onLid.map(() => null),
        null,
        false,
        ...free.map(() => false),
      ]);
    // Without the pair's outline there is something unknown against the third piece.
    expect(check.doubtful([outline(near), ...free.map(outline)], SIDE)[0]).toBeNull();
    // A line in the middle of something, with nothing to see under it, is wrong.
    expect(check.doubtful([outline([383, 390]), ...free.map(outline)], SIDE)[0]).toBe(true);
  }, 60_000);
});

describe('which spots of known pieces are empty', () => {
  it('those of pieces taken away, also a little off; not of one that lies there, whatever its colour', async () => {
    const cv = await getCv();
    const away = (i: number) => i % 3 === 1;
    const check = checkOn(cv, [
      ...AT.map((p, i) => piece(p, [...COLOURS.slice(0, 4), PINK][i % 5]!)).filter((_, i) => !away(i)),
      // Something else on one of the empty spots.
      { ...rect(AT[4]![0] - 60, AT[4]![1] - 60, AT[4]![0] + 60, AT[4]![1] + 60), rgb: [150, 170, 200] },
    ]);
    // The photo is matched to the catalog to within 1.5 mm.
    for (const [dx, dy] of [
      [0, 0],
      [6, 0],
      [0, -6],
    ] as Point[])
      expect(check.empty(AT.map(([x, y]) => outlineOf(cv, pieceShape([x + dx, y + dy])))), `${dx}, ${dy} px off`).toEqual(AT.map((_, i) => away(i) && i !== 4));
    // Not one that is partly out of the photo.
    const out: Point[] = [
      [-10, 500],
      [1110, 500],
      [560, 20],
      [560, 940],
    ];
    expect(check.empty(out.map((p) => outlineOf(cv, pieceShape(p))))).toEqual(out.map(() => false));
    expect(check.empty([[]])).toEqual([false]);
    // Seen from a tilted close-up, a piece far off on the table can be anywhere, even at infinity.
    const far = [Infinity, 1e12, NaN].map((x) => [300, 300, x, 300, 300, 380]);
    expect(check.empty(far)).toEqual([false, false, false]);
  }, 60_000);

  it('in the shadows of hands and under lamps', async () => {
    const cv = await getCv();
    let empty = 0;
    let seen = 0;
    for (const seed of [0, 1, 7, 8]) {
      const { img, at } = shadowsAndLamps(seed);
      const { check } = secondLookOn(cv, img);
      const spots = (ps: Point[]) => check!.empty(ps.map((p) => outlineOf(cv, pieceShape(p))));
      expect(spots(at), `seed ${seed}`).toEqual(at.map(() => false));
      const away = ROWS.filter((p) => !at.includes(p));
      empty += away.length;
      seen += spots(away).filter(Boolean).length;
    }
    expect(empty).toBeGreaterThan(30);
    expect(seen / empty).toBeGreaterThan(0.9);
  }, 60_000);
});

describe('which spots can’t be told', () => {
  it('those where a lamp has burnt the photo out: a piece there looks like the table', async () => {
    const cv = await getCv();
    // The middle piece lies under the lamp, and nothing of it is to be seen.
    const mid = AT[9]!;
    const light = (x: number, y: number) => (Math.hypot(x - mid[0], y - mid[1]) < 100 ? 2.4 : 1);
    const pale = AT.map((p, i) => piece(p, i % 2 ? [225, 220, 216] : DARK)).filter((_, i) => i !== 3);
    const { check } = secondLookOn(cv, drawTable(pale, { ...SIZE, light }));
    expect(check!.empty([AT[3]!, mid].map((p) => outlineOf(cv, pieceShape(p))))).toEqual([true, false]);
  }, 60_000);

  it('those that reach out of the area looked at', () => {
    const [w, h] = [60, 60];
    const spot: Vec2[] = [
      [15, 15],
      [45, 15],
      [45, 45],
      [15, 45],
    ];
    const empty = (change: (m: CheckMaps, p: number, x: number, y: number) => void) => {
      // Smooth table (4), reached by the table (8), everywhere.
      const m: CheckMaps = { k: 1, w, h, rgb: new Uint8Array(3 * w * h).fill(200), bits: new Uint8Array(w * h).fill(4 | 8) };
      for (let p = 0; p < w * h; p++) change(m, p, p % w, Math.floor(p / w));
      return emptySpots(m, [spot])[0];
    };
    expect(empty(() => {})).toBe(true);
    // Outside the area (16): a corner of the spot is enough. Beside the spot it doesn't matter.
    expect(empty((m, p, x, y) => void (x < 18 && y < 18 && (m.bits[p] = 4 | 8 | 16)))).toBe(false);
    expect(empty((m, p, x, y) => void (x < 13 && y < 60 && (m.bits[p] = 4 | 8 | 16)))).toBe(true);
    // Burnt out in all three colours along two thirds of it; one colour alone is no more than bright.
    expect(empty((m, p, _, y) => void (y < 40 && m.rgb.fill(255, 3 * p, 3 * p + 3)))).toBe(false);
    expect(empty((m, p, _, y) => void (y < 40 && m.rgb.fill(255, 3 * p, 3 * p + 1)))).toBe(true);
  });
});

describe('checkMaps', () => {
  it('shrinks the maps until a piece’s side is about 26 px and packs them', () => {
    const [width, height] = [105, 52];
    const n = width * height;
    const maps = {
      width,
      height,
      rgb: new Uint8Array(3 * n).map((_, i) => [10, 20, 30][i % 3]! + (Math.floor(i / 3) % 2 ? 1 : 0)),
      range: new Uint8Array(n),
      table: new Uint8Array(n),
      flow: new Uint8Array(n).fill(1),
      allowed: new Uint8Array(n).fill(1),
    };
    // The first 2 × 2 px: one with an edge; the second: two; the third: outside the area; the fourth: table.
    maps.range[0] = 25;
    maps.range[2] = maps.range[3] = 60;
    maps.allowed[4] = 0;
    maps.table[6] = maps.table[7] = 1;
    const m = checkMaps(maps, 52);
    expect([m.k, m.w, m.h]).toEqual([2, 52, 26]);
    // An edge anywhere 2, over half of it 1, table 4, reached by the table 8, outside 16.
    expect([...m.bits.slice(0, 5)]).toEqual([2 | 8, 1 | 2 | 8, 8 | 16, 4 | 8, 8]);
    expect([...m.rgb.slice(0, 3)]).toEqual([11, 21, 31]);
    // Small pieces are not made bigger.
    expect(checkMaps(maps, 12).k).toBe(1);
  });
});
