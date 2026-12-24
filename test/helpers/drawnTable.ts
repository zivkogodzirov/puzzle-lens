/**
 * Drawn tables for the piece finder's tests: a cream one-colour table seen straight from above, with things lying on it
 * (pieces, boxes, a coin …), each a shape with a colour, a dark cut line round it and a thin shadow below left. No photo is
 * needed, so each rule can be tested on its own.
 */
import type { PixelBuffer } from '../../src/cv/frameAnalyser';
import { findPieces, type FindResult, type SecondLook } from '../../src/cv/pieceFinder';
import { withScope } from '../../src/cv/scope';
import type { SmallRgb } from '../../src/cv/tableModel';
import { generatePuzzle } from '../synth/index';
import type { Cv } from './cv';
import { rng } from './images';

export type Rgb = [number, number, number];
export type Point = [number, number];

/** The cream table. */
export const TABLE: Rgb = [201, 190, 180];
/** Pinkish-white print with the table's brightness: 3 to 4 % of tint is all that tells it from the table. */
export const PINK: Rgb = [207, 188, 183];
export const DARK: Rgb = [60, 72, 105];

export interface Thing {
  /** Whether a point is on it (photo px). */
  has: (x: number, y: number) => boolean;
  /** Box round it, [x0, y0, x1, y1]: nothing of it is outside. */
  box: [number, number, number, number];
  /** Its colour (at a point). */
  rgb: Rgb | ((x: number, y: number) => Rgb);
  /** Its cut side: this wide (px) inside its border and this dark (× its colour), at a point. */
  rim?: { px: number; dark: number | ((x: number, y: number) => number) };
  /** Its shadow: this far (px) below left and this dark (× the table). */
  shadow?: { px: number; dark: number };
}

/** A piece-like shape (72 px: 18 mm at 4 px per mm), a knob on the right and a blank on the top. */
export function pieceShape([cx, cy]: Point, half = 36): Pick<Thing, 'has' | 'box'> {
  const k = half / 36;
  return {
    has: (x, y) => {
      const u = x - cx;
      const v = y - cy;
      if (Math.hypot(u - 44 * k, v) < 12 * k) return true;
      if (Math.hypot(u, v + 34 * k) < 11 * k) return false;
      return Math.abs(u) <= half && Math.abs(v) <= half;
    },
    box: [cx - half - 8, cy - half - 8, cx + 60 * k + 8, cy + half + 8],
  };
}

export function rect(x0: number, y0: number, x1: number, y1: number): Pick<Thing, 'has' | 'box'> {
  return { has: (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1, box: [x0 - 8, y0 - 8, x1 + 8, y1 + 8] };
}

/** A loose piece with a clear cut line and shadow. */
export function piece(at: Point, rgb: Thing['rgb'], more: Partial<Thing> = {}): Thing {
  return { ...pieceShape(at), rgb, rim: { px: 1.5, dark: 0.72 }, shadow: { px: 3, dark: 0.75 }, ...more };
}

/** A piece cut like a real one, with knobs and hollows. */
export interface CutPiece extends Thing {
  /** Its true outline (flat, photo px). */
  o: number[];
}

/** 80 pieces with a knob or a hollow on each side (a few are edge pieces), by a puzzle maker's die (test/synth); mm round their middles. */
let dies: number[][] | null = null;

/** Piece `die` of these, turned by some degrees, with its middle at a point (4 px per mm). */
export function cutPiece(die: number, at: Point, turn: number, rgb: Thing['rgb'], more: Partial<Thing> = {}): CutPiece {
  dies ??= generatePuzzle({ cols: 10, rows: 8, cellMm: [18.2, 18.2], seed: 5 }).pieces.map((p) => p.outlineMm);
  const mm = dies[die % dies.length]!;
  const mid = measure(mm);
  const [c, s] = [4 * Math.cos((turn * Math.PI) / 180), 4 * Math.sin((turn * Math.PI) / 180)];
  const o: number[] = [];
  for (let i = 0; i < mm.length; i += 2) {
    const [x, y] = [mm[i]! - mid.x, mm[i + 1]! - mid.y];
    o.push(at[0] + c * x - s * y, at[1] + s * x + c * y);
  }
  const xs = o.filter((_, i) => i % 2 === 0);
  const ys = o.filter((_, i) => i % 2 === 1);
  const [x0, y0] = [Math.floor(Math.min(...xs)) - 1, Math.floor(Math.min(...ys)) - 1];
  const [w, h] = [Math.ceil(Math.max(...xs)) + 2 - x0, Math.ceil(Math.max(...ys)) + 2 - y0];
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (inOutline(o, x + x0, y + y0)) m[y * w + x] = 1;
  return {
    has: (x, y) => x >= x0 && y >= y0 && x < x0 + w && y < y0 + h && m[Math.floor(y - y0) * w + Math.floor(x - x0)] === 1,
    box: [x0, y0, x0 + w, y0 + h],
    rgb,
    rim: { px: 1.5, dark: 0.72 },
    shadow: { px: 3, dark: 0.75 },
    o,
    ...more,
  };
}

/**
 * `n` pieces pushed together round a point, each turned at random: each touches one or more of the others. `into`: so far (px) they are
 * pushed on then, on top of those that lie there.
 */
export function pushedTogether(seed: number, n: number, [cx, cy]: Point, colours: Array<Thing['rgb']>, into = 0): CutPiece[] {
  const r = rng(seed);
  const out: CutPiece[] = [];
  for (let i = 0; i < n; i++) {
    const [die, turn, way] = [Math.floor(r() * 80), r() * 360, r() * 2 * Math.PI];
    const put = (d: number) => cutPiece(die, [Math.round(cx + d * Math.cos(way)), Math.round(cy + d * Math.sin(way))], turn, colours[i % colours.length]!);
    if (!i) {
      out.push(put(0));
      continue;
    }
    // From outside inwards, until it is against another one.
    let d = 90 * Math.sqrt(n) + 100;
    const meets = (q: CutPiece) =>
      out.some((p) => {
        for (let y = Math.max(p.box[1], q.box[1]); y < Math.min(p.box[3], q.box[3]); y++)
          for (let x = Math.max(p.box[0], q.box[0]); x < Math.min(p.box[2], q.box[2]); x++) if (p.has(x, y) && q.has(x, y)) return true;
        return false;
      });
    for (const step of [16, 4, 1]) {
      while (d > 0 && !meets(put(d))) d -= step;
      d += step;
    }
    out.push(put(d - into));
  }
  return out;
}

export interface DrawOptions {
  width?: number;
  height?: number;
  seed?: number;
  /** ± grey levels of noise, each colour channel on its own (a real photo's colour noise). */
  noise?: number;
  table?: Rgb;
  /** The light on the table and everything on it (factor per channel). */
  light?: (x: number, y: number) => Rgb | number;
}

/** Things are drawn in their order: a later one lies on the earlier ones. */
export function drawTable(things: Thing[], o: DrawOptions = {}): PixelBuffer {
  const { width: W = 1600, height: H = 1200, seed = 7, noise = 5, table = TABLE, light } = o;
  const a = new Float32Array(W * H * 3);
  for (let p = 0; p < W * H; p++) a.set(table, p * 3);
  for (const t of things) {
    const s = t.shadow?.px ?? 0;
    const x0 = Math.max(0, Math.floor(t.box[0] - s));
    const y0 = Math.max(0, Math.floor(t.box[1]));
    const x1 = Math.min(W, Math.ceil(t.box[2]));
    const y1 = Math.min(H, Math.ceil(t.box[3] + s));
    const r = t.rim?.px ?? 0;
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const k = (y * W + x) * 3;
        if (!t.has(x, y)) {
          if (s && t.has(x + s, y - s)) for (let c = 0; c < 3; c++) a[k + c]! *= t.shadow!.dark;
          continue;
        }
        const rgb = typeof t.rgb === 'function' ? t.rgb(x, y) : t.rgb;
        const atRim = r > 0 && (!t.has(x - r, y) || !t.has(x + r, y) || !t.has(x, y - r) || !t.has(x, y + r));
        const f = !atRim ? 1 : typeof t.rim!.dark === 'function' ? t.rim!.dark(x, y) : t.rim!.dark;
        for (let c = 0; c < 3; c++) a[k + c] = rgb[c]! * f;
      }
  }
  const rand = rng(seed);
  const data = new Uint8Array(W * H * 4);
  for (let y = 0, p = 0; y < H; y++)
    for (let x = 0; x < W; x++, p++) {
      const l = light ? light(x, y) : 1;
      for (let c = 0; c < 3; c++) {
        const v = a[p * 3 + c]! * (typeof l === 'number' ? l : l[c]!) + (rand() - 0.5) * 2 * noise;
        data[p * 4 + c] = Math.max(0, Math.min(255, Math.round(v)));
      }
      data[p * 4 + 3] = 255;
    }
  return { data, width: W, height: H, stride: W * 4 };
}

/** The finder on a drawn table (4 px per mm, seen straight from above). */
export function findOn(cv: Cv, img: PixelBuffer, more: Partial<Parameters<typeof findPieces>[2]> = {}): FindResult {
  const { width: W, height: H } = img;
  const ppm = 4;
  return findPieces(cv, img, {
    imgToTable: [1 / ppm, 0, -W / 2 / ppm, 0, 1 / ppm, -H / 2 / ppm, 0, 0, 1],
    tableToImg: [ppm, 0, W / 2, 0, ppm, H / 2, 0, 0, 1],
    map: null,
    table: null,
    pxPerMm: ppm,
    zoom: 1,
    pieceAreaMm2: 330,
    withGlareMask: false,
    ...more,
  });
}

/** The finder's second look on a drawn table, with the check of its outlines (src/cv/outlineCheck.ts). */
export function secondLookOn(cv: Cv, img: PixelBuffer): SecondLook {
  const r = findOn(cv, img, { secondLater: true });
  return r.second?.() ?? r;
}

/** A drawn table as the finder's small detection image (factor 1). */
export function asSmall(img: PixelBuffer): SmallRgb {
  const { width, height, data } = img;
  const rgb = new Uint8Array(width * height * 3);
  const minY = new Uint8Array(width * height);
  for (let p = 0; p < minY.length; p++) {
    for (let c = 0; c < 3; c++) rgb[p * 3 + c] = data[p * 4 + c]!;
    minY[p] = Math.round((data[p * 4]! + 2 * data[p * 4 + 1]! + data[p * 4 + 2]!) / 4);
  }
  return { width, height, rgb, factor: 1, minY };
}

/** The middle and the area of a flat outline [x0, y0, x1, y1, …]. */
export function measure(o: number[]): { x: number; y: number; area: number } {
  let a = 0;
  let x = 0;
  let y = 0;
  for (let i = 0, n = o.length; i < n; i += 2) {
    const j = (i + 2) % n;
    const cr = o[i]! * o[j + 1]! - o[j]! * o[i + 1]!;
    a += cr;
    x += (o[i]! + o[j]!) * cr;
    y += (o[i + 1]! + o[j + 1]!) * cr;
  }
  return { x: x / (3 * a), y: y / (3 * a), area: Math.abs(a / 2) };
}

/** The true outline of a thing (flat, photo px), or of its biggest part where `keep`. */
export function outlineOf(cv: Cv, t: Pick<Thing, 'has' | 'box'>, keep: (x: number, y: number) => boolean = () => true): number[] {
  const [x0, y0, x1, y1] = t.box.map(Math.floor) as [number, number, number, number];
  return withScope((sc) => {
    const mask = sc.keep(new cv.Mat(y1 - y0, x1 - x0, cv.CV_8UC1));
    for (let y = y0, p = 0; y < y1; y++) for (let x = x0; x < x1; x++, p++) mask.data[p] = t.has(x, y) && keep(x, y) ? 255 : 0;
    const contours = sc.keep(new cv.MatVector());
    cv.findContours(mask, contours, sc.keep(new cv.Mat()), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    let best: number[] = [];
    for (let i = 0; i < contours.size(); i++) {
      const c = sc.keep(contours.get(i));
      if (c.data32S.length > best.length) best = Array.from(c.data32S as Int32Array);
    }
    return best.map((v, i) => v + (i % 2 ? y0 : x0));
  });
}

/** Whether a point is inside a flat outline. */
export function inOutline(o: number[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, n = o.length, j = n - 2; i < n; j = i, i += 2) {
    const yi = o[i + 1]!;
    const yj = o[j + 1]!;
    if (yi > y !== yj > y && x < ((o[j]! - o[i]!) * (y - yi)) / (yj - yi) + o[i]!) c = !c;
  }
  return c;
}

/** Table tops for `randomTable`. */
const TABLES: Rgb[] = [
  TABLE,
  [226, 225, 222], // white
  [150, 150, 152], // grey
  [205, 170, 125], // pine
  [110, 80, 58], // dark wood
  [70, 90, 140], // blue
  [60, 110, 80], // green felt
  [38, 38, 41], // black
];

/**
 * A table of its own for each seed: another table top, light from another side (sometimes a lamp's spot or a shadow at the edge),
 * other cut lines and shadows, and about 30 pieces: 2 of 7 almost the table's colour, others white, dark, plain, printed, or half
 * the table's colour. `joined`: many of them in joined pairs.
 */
export function randomTable(seed: number, joined = false): Drawn {
  const r = rng(seed * 7919 + 13);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)]!;
  const between = (a: number, b: number) => a + (b - a) * r();
  const table = pick(TABLES);
  // The side the light comes from: bright cut lines there, dark ones and a shadow on the other side.
  const angle = r() * 2 * Math.PI;
  const [lx, ly] = [Math.cos(angle), Math.sin(angle)];
  const slope = 0.3 * r();
  const slopeAt = r() * 2 * Math.PI;
  const lamp = r() < 0.4 ? { x: between(200, 1400), y: between(200, 1000), s: between(90, 210), a: between(0.05, 0.3) } : null;
  const dim = r() < 0.3 ? { x: between(1300, 1500), s: between(15, 30), a: between(0.15, 0.45) } : null;
  const bright = between(0.84, 0.97);
  const dark = between(0.6, 0.88);
  const shadow = { px: between(2, 5), dark: between(0.6, 0.92) };
  const like = (k: number): Rgb => [table[0] * (1 + k * (r() - 0.5)), table[1] * (1 + k * (r() - 0.5)), table[2] * (1 + k * (r() - 0.5))];
  const any = (): Rgb => [between(30, 230), between(30, 230), between(30, 230)];
  const things: Thing[] = [];
  const at: Point[] = [];
  const shapes: Shape[] = [];
  const add = (p: Point, turn: number) => {
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    const u = (x: number, y: number) => (x - p[0]) * c + (y - p[1]) * s;
    const v = (x: number, y: number) => (y - p[1]) * c - (x - p[0]) * s;
    const has = (x: number, y: number): boolean => {
      const a = u(x, y);
      const b = v(x, y);
      if (Math.hypot(a - 44, b) < 12 || Math.hypot(a, b + 44) < 12) return true;
      if (Math.hypot(a, b - 30) < 12 || Math.hypot(a + 30, b) < 12) return false;
      return Math.abs(a) <= 36 && Math.abs(b) <= 36;
    };
    const kind = pick(['like', 'like', 'white', 'dark', 'plain', 'half', 'print']);
    const one: Rgb =
      kind === 'like' ? like(0.1) : kind === 'white' ? [228, 226, 224] : kind === 'dark' ? [between(40, 80), between(40, 80), between(50, 100)] : any();
    const two: Rgb = kind === 'half' ? like(0.08) : any();
    const fu = between(0.3, 0.9);
    const fv = between(0.3, 0.9);
    const print = (x: number, y: number): Rgb => {
      const k = 0.5 + 0.5 * Math.sin(u(x, y) * fu) * Math.cos(v(x, y) * fv);
      return [one[0] * k + two[0] * (1 - k), one[1] * k + two[1] * (1 - k), one[2] * k + two[2] * (1 - k)];
    };
    const box: Thing['box'] = [p[0] - 70, p[1] - 70, p[0] + 70, p[1] + 70];
    things.push(
      { has: (x, y) => has(x + lx * shadow.px, y + ly * shadow.px), box, rgb: table.map((q) => q * shadow.dark) as Rgb },
      {
        has,
        box,
        rgb: kind === 'half' ? (x, y) => (u(x, y) > 0 ? one : two) : kind === 'print' ? print : one,
        rim: { px: 1.5, dark: (x, y) => ((x - p[0]) * lx + (y - p[1]) * ly > 0 ? bright : dark) },
      },
    );
    at.push(p);
    shapes.push({ has, box, knob: [p[0] + 44 * c, p[1] + 44 * s], kind });
  };
  for (let j = 0; j < 5; j++) {
    let mate: { p: Point; turn: number } | null = null;
    for (let i = 0; i < 7; i++) {
      if (joined && i % 2) {
        // The knob of the piece before it is in this one's blank.
        if (!mate) continue;
        const gap = between(73, 75);
        const p: Point = [mate.p[0] + gap * Math.cos(mate.turn), mate.p[1] + gap * Math.sin(mate.turn)];
        if (Math.min(p[0], p[1]) >= 80 && p[0] <= 1520 && p[1] <= 1120) add(p, mate.turn);
        continue;
      }
      const chance = r();
      if (!joined && chance < 0.15) continue;
      const p: Point = [150 + i * 215 + between(-20, 20), 150 + j * 225 + between(-20, 20)];
      const turn = r() * 2 * Math.PI;
      mate = joined && chance < 0.6 ? { p, turn } : null;
      if (!joined || (Math.min(p[0], p[1]) >= 80 && p[0] <= 1520 && p[1] <= 1120)) add(p, turn);
    }
  }
  const light = (x: number, y: number): Rgb => {
    let k = 1 + slope * (((x - 800) / 1600) * Math.cos(slopeAt) + ((y - 600) / 1200) * Math.sin(slopeAt));
    let blue = 0;
    if (lamp) {
      const g = lamp.a * Math.exp(-((x - lamp.x) ** 2 + (y - lamp.y) ** 2) / (2 * lamp.s * lamp.s));
      k *= 1 + g;
      blue = 0.3 * g;
    }
    if (dim) k *= 1 - dim.a / (1 + Math.exp((dim.x - x) / dim.s));
    return [k * (1 - blue), k, k * (1 + blue)];
  };
  return { img: drawTable(things, { seed, noise: between(2, 7), table, light }), at, shapes };
}

// ---- Other lights, other table tops, trays ------------------------------------------------------------

export interface Drawn {
  img: PixelBuffer;
  /** The middle of each piece. */
  at: Point[];
  /** The shape of each (randomTable, patternedTable). */
  shapes?: Shape[];
}

export interface Shape extends Pick<Thing, 'has' | 'box'> {
  /** The middle of one of its knobs (12 px round). */
  knob: Point;
  /** 'like': almost the table's colour; 'half': on one side. */
  kind: string;
}

/** 35 pieces in five rows, none quite in line. */
export const ROWS: Point[] = [0, 1, 2, 3, 4].flatMap((j) =>
  [0, 1, 2, 3, 4, 5, 6].map((i): Point => [130 + i * 215 + 17 * ((j * 3 + i * 5) % 5), 120 + j * 230 + 13 * ((j * 2 + i * 3) % 7)]),
);
/** Dark, pinkish, brown, white and pale pieces, in turn. */
export const MIXED: Rgb[] = [DARK, PINK, [150, 110, 90], [225, 220, 216], [212, 194, 190]];

function toLine(a: Point, b: Point, x: number, y: number): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}

/** Shadows of hands and arms (one to five, hard or soft, light or deep) and up to two lamps, on a cream, white, grey or pine table. */
export function shadowsAndLamps(seed: number): Drawn {
  const r = rng(seed * 131 + 9);
  const between = (a: number, b: number) => a + (b - a) * r();
  const table = TABLES[seed % 4]!;
  const soft = Math.exp(between(Math.log(1.5), Math.log(30)));
  const deep = between(0.12, 0.6);
  const arms = Array.from({ length: 1 + Math.floor(r() * 5) }, () => {
    const a: Point = [between(200, 1400), between(200, 1000)];
    const turn = between(0, 6.28);
    const long = between(50, 500);
    return { a, b: [a[0] + long * Math.cos(turn), a[1] + long * Math.sin(turn)] as Point, r: between(20, 130) };
  });
  const lamps = Array.from({ length: Math.floor(r() * 3) }, () => ({
    x: between(100, 1500),
    y: between(100, 1100),
    s: between(40, 200),
    k: between(0.05, 0.35),
    hard: r() < 0.4,
  }));
  const light = (x: number, y: number): Rgb => {
    const d = Math.min(...arms.map((c) => toLine(c.a, c.b, x, y) - c.r));
    let k = 1 - deep / (1 + Math.exp(d / soft));
    let blue = 0;
    for (const m of lamps) {
      const q = ((x - m.x) ** 2 + (y - m.y) ** 2) / (2 * m.s * m.s);
      const g = m.k * (m.hard ? 1 / (1 + Math.exp(6 * (q - 1))) : Math.exp(-q));
      k *= 1 + g;
      blue += 0.3 * g;
    }
    return [k * (1 - blue), k, k * (1 + blue)];
  };
  const pink: Rgb = [table[0] * 1.03, table[1] * 0.99, table[2] * 1.017];
  const at = ROWS.filter(() => r() < 0.7);
  const things = at.map((p, i) => piece(p, i % 5 === 1 ? pink : MIXED[i % 5]!));
  return { img: drawTable(things, { light, table, noise: between(2, 6), seed }), at };
}

/** `randomTable` with a pattern on the table and all on it: streaks, veins, a weave, scratches or clouds, 1.5 to 8 % strong. */
export function patternedTable(seed: number): Drawn {
  const { img, at, shapes } = randomTable(seed);
  const amp = [0.015, 0.03, 0.05, 0.08][Math.floor(seed / 5) % 4]!;
  const q = (seed * 37) % 11;
  const wave = (a: number) => (Math.sin(a) + 0.5 * Math.sin(2.3 * a + 1) + 0.35 * Math.sin(4.7 * a + 2)) / 1.85;
  const thread = (2 * Math.PI) / (5 + (q % 5));
  const scratches = Array.from({ length: 14 }, (_, l) => [Math.cos(l * 1.7 + q), Math.sin(l * 1.7 + q), (l * 173 + 60 * q) % 1500] as const);
  const patterns: Array<(x: number, y: number) => number> = [
    (x, y) => 1 + amp * wave((y + 14 * Math.sin(x / 210 + q) + 5 * Math.sin(x / 57)) / (5 + q)),
    (x, y) => 1 - amp * 2 * Math.exp(-((Math.abs(Math.sin((x + 90 * Math.sin(y / 130 + q) + 30 * Math.sin(y / 41)) / 95)) / 0.09) ** 2)),
    (x, y) => 1 + (amp / 2) * (Math.sin(x * thread) + Math.sin(y * thread)),
    (x, y) => (scratches.some(([c, s, d]) => Math.abs(x * c + y * s - d) < 1.6) ? 1 - amp * 2 : 1),
    (x, y) => 1 + amp * wave((x + 50 * Math.sin(y / 90 + q)) / 48) * Math.sin((y + 40 * Math.sin(x / 80)) / 52),
  ];
  const pattern = patterns[seed % 5]!;
  for (let p = 0; p < img.data.length; p += 4) {
    const k = pattern((p / 4) % img.width, Math.floor(p / 4 / img.width));
    for (let c = 0; c < 3; c++) img.data[p + c] = Math.max(0, Math.min(255, Math.round(img.data[p + c]! * k)));
  }
  return { img, at, shapes };
}

/** A printed letter (F), 80 × 110 px. */
export function letter(x: number, y: number): Thing {
  const bars = [rect(x, y, x + 16, y + 110), rect(x, y, x + 80, y + 16), rect(x, y + 48, x + 60, y + 64)];
  return { has: (a, b) => bars.some((q) => q.has(a, b)), box: [x - 5, y - 5, x + 90, y + 120], rgb: [60, 60, 70] };
}

/** The front of a puzzle's box as printed: a pink sky with two soft clouds. */
const SKY: Rgb = [228, 212, 208];
const cloud = ([cx, cy]: Point): Thing => {
  const far = (x: number, y: number) => Math.hypot((x - cx) / 75, (y - cy) / 40);
  return {
    has: (x, y) => far(x, y) < 1,
    box: [cx - 80, cy - 45, cx + 80, cy + 45],
    rgb: (x, y) => {
      const k = Math.min(1, (1 - far(x, y)) * 2.2);
      return [140, 110, 112].map((v, c) => SKY[c]! * (1 - k) + v * k) as Rgb;
    },
  };
};

/**
 * The puzzle's box in the lower right corner of the photo, from x0, y0: grey sides with a red label on each, a white band with letters and the
 * printed puzzle piece (a piece's shape without a cut edge, middle at x0 + 260, y0 + 130), and a picture: the sky, below it a dark city.
 */
export function puzzleBox(x0: number, y0: number, X = 1600, Y = 1200, band: Rgb = [232, 230, 226]): Thing[] {
  const label = (x: number, y: number) => (x < x0 + 45 && y > y0 + 200 && y < y0 + 330) || (y < y0 + 45 && x > x0 + 300 && x < x0 + 420);
  return [
    { ...rect(x0, y0, X, Y), rgb: (x, y) => (label(x, y) ? [150, 70, 90] : [128, 124, 126]), rim: { px: 2, dark: 0.7 }, shadow: { px: 5, dark: 0.7 } },
    { ...rect(x0 + 45, y0 + 45, X, Y), rgb: band },
    { ...rect(x0 + 110, y0 + 210, X, Y), rgb: SKY },
    cloud([x0 + 260, y0 + 280]),
    cloud([x0 + 470, y0 + 300]),
    { ...rect(x0 + 110, y0 + 390, X, Y), rgb: (x, y) => (((x >> 4) * 7 + (y >> 4) * 13) % 5 > 2 ? [60, 66, 96] : [130, 104, 92]) },
    ...[90, 360, 460, 560].map((x) => letter(x0 + x, y0 + 75)),
    { ...pieceShape([x0 + 260, y0 + 130], 38), rgb: [100, 118, 172] },
  ];
}

/** A box lid or a sheet of paper (from 200, 200 to `corner`) with single pieces and touching pairs on it, and 11 pieces beside it. */
export function tray(corner: Point, rgb: Rgb, singles: number, pairs: number, o: { pale?: boolean; seed?: number } = {}): Drawn {
  const spots: Point[] = [];
  for (let y = 275; y < corner[1] - 60; y += 120) for (let x = 275; x < corner[0] - 150; x += 205) spots.push([x, y]);
  const on = spots.slice(0, singles + pairs).flatMap((p, i): Point[] => (i < singles ? [p] : [p, [p[0] + 73, p[1]]]));
  const beside: Point[] = [
    ...[250, 500, 750].flatMap((y): Point[] => [
      [1100, y],
      [1350, y],
    ]),
    ...[0, 1, 2, 3, 4].map((i): Point => [200 + 260 * i, 1000]),
  ];
  const at = [...on, ...beside];
  const colours: Rgb[] = o.pale ? [DARK, [225, 220, 216], PINK, [212, 194, 190]] : [DARK, [150, 110, 90], [90, 130, 80]];
  const lid: Thing = { ...rect(200, 200, ...corner), rgb, rim: { px: 2, dark: 0.75 }, shadow: { px: 5, dark: 0.6 } };
  return { img: drawTable([lid, ...at.map((p, i) => piece(p, colours[i % colours.length]!))], { seed: o.seed ?? 7 }), at };
}
