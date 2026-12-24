/**
 * Second look (M10 part 4): the pale pieces the colour test missed, found by their edges.
 *
 * On a smooth one-colour table a pale piece can have almost exactly the table's colour (the owner's
 * skyline puzzle: pinkish-white sky pieces on a cream table), and the table itself changes colour
 * under a lamp or towards its edge, so no colour threshold finds the one without the other. But the
 * table changes smoothly, and every piece ends in an edge all round: a step in some colour channel,
 * the dark line of its cut side, or the light line of its bevel. So what the finder left over is cut
 * into smooth surfaces, connected areas without an edge in them. The big one is the table, however it
 * is lit; a piece-sized one is the inside of a pale piece. (The owner's idea: the table is one
 * colour, so skip the table and count what is left.)
 *
 * 1. Edge range: the largest colour range (R, G or B) over ± 2 px of the small detection image.
 * 2. Pixels join up from the smoothest to the roughest. An area that has the size of a piece's inside
 *    when it is about to join the table (or grow past one piece) is kept: each piece gets the level
 *    that suits it, low for one barely different from the table, high under a lamp, where the table's
 *    own grain shows.
 * 3. The insides and the table grow towards each other, brightest and smoothest pixels first, and meet
 *    at the dark cut line (a watershed): that is the piece's outline.
 * 4. Kept when it has a piece's size and shape, an edge all round (a faint one will do on the side the
 *    light comes from), and another colour than the table right next to it. One with almost the table's
 *    colour must be plain print as well: a large, smooth inside.
 * 5. What the table can't flow into over the pixels left without crossing a dark line is a piece, too,
 *    or a few touching ones, however busy the print: pieces lost in a lamp's shine or in a shadow
 *    (tableFlow, closedAreas).
 * 6. A box, a lid or a sheet of paper on the table has print of its own. plainThings finds these, with
 *    the sides and the pictures of a box; the piece finder drops the outlines on them (withoutPrint),
 *    unless they hold real pieces (a tray).
 */
import type { Cv } from './loadCv';
import { withScope } from './scope';
import { fillPolygons, polygonBox, type SmallRgb } from './tableModel';
import type { Vec2 } from '../project/types';

export const SURF = {
  /** Edge range: over ± this many px. */
  reach: 2,
  /** An outline has an edge where the edge range near it (± 2 px) is at least this. */
  edge: 25,
  /** Pixels rougher than this are edges at any level (8-bit colour range). */
  maxLevel: 26,
  /** The table for sure: joined at this level. */
  tableLevel: 5,
  /**
   * A second smooth area is table, too (inside a frame, or in a shadow): this many pieces big, this share of it the table's colour
   * or table in a shadow, and the table's tint (areaSteps). Table on the owner's photos: ≥ 0.97 and mostly ≤ 0.054, in a drawn
   * phone's shadow from 0.85; boxes and lids have a tint ≥ 0.058 or at most 0.83 of the table's colour (but for two bits of
   * printed sky on a box, which do no harm).
   */
  tableMin: 3,
  tableVotes: 0.85,
  tableTint: 0.055,
  /** The inside of a piece, relative to a piece's top face (it stops at the bevel, 1–2 mm inside the edge). */
  coreMin: 0.08,
  coreMax: 1.2,
  /** The grown piece: area relative to a piece's top face, solidity, and box aspect. */
  areaMin: 0.56,
  areaMax: 1.65,
  solidityMin: 0.6,
  solidityMax: 0.95,
  aspectMax: 2.2,
  /**
   * A real edge all round: relief along the border (how dark against the table, and how uneven), 10th and 50th percentile. Low
   * enough for light from one side, where the lit half of a piece's border is hardly an edge.
   */
  rim10: 12,
  rim50: 50,
  /** Two insides are one piece (a narrow waist parts them) when they share this much border (× a piece's side). */
  joinBorder: 0.12,
  joinAreaMax: 1.35,
  /** The table's colour next to a piece is taken where the relief is at most this (not its shadow). */
  plain: 40,
  /** Its mean colour differs from the table round it by this (relative; brightness, or between two channels). */
  minShift: 0.025,
  /**
   * A piece this close to the table's colour is plain print: its inside is at least this share of it (≥ 0.35 on the owner's
   * photos; a strip of table between a piece and a crease in the table 0.18, IMG_9280).
   */
  faint: 0.1,
  faintCore: 0.27,
  /** At least this share of its border meets the table: not a patch shut in by pieces, or a part of something else. */
  openMin: 0.45,
  /** What the table can't flow into: the wall round it, and its area relative to a piece's top face (up to a few touching pieces). */
  wall: 45,
  closedMin: 0.6,
  closedMax: 8,
  /**
   * A plain thing on the table (plainThings): smooth at this level, at least this many pieces big, a border of its own (× a
   * piece's side) that is a colour step, and another tint or brightness than the table near it. Boxes and lids: tint ≥ 0.06;
   * table shut in by a built puzzle ≤ 0.02.
   */
  thingLevel: 8,
  thingMin: 1.7,
  thingStep: 18,
  thingBorder: 1.5,
  thingTint: 0.045,
  thingShade: 0.2,
  /**
   * What belongs to it although it isn't plain (wholeThings): the sides of a box, its pictures. Where the table can't flow to beside the plain
   * part: all of such an area when at least `thingMost` of it is plain (the owner's boxes: from 0.37; a half-built puzzle with some plain
   * print, or a bag: at most 0.25), else so far from the plain part (× a piece's side).
   */
  thingMost: 0.3,
  thingReach: 2.5,
  /**
   * Printed sky can have the table's colour. A smooth area is no table but a part of the thing when that shuts it in along this share of its
   * border (without what is smaller than `thingSmall` pieces: clouds, loose pieces), it has a tint of its own, and it is at most
   * `thingShutArea` of the table (a box can lie across the photo, with table on both sides in different light). The sky on the owner's box:
   * 0.5 with a tint of 0.038. Table beside a box: 0.34 with 0.024; inside a built puzzle: 0.
   */
  thingShut: 0.25,
  thingShutTint: 0.03,
  thingShutArea: 0.25,
  thingSmall: 5,
  /** Its outline: without strips narrower than twice this (× a piece's side), such as the table's rim behind a box… */
  thingStrip: 0.35,
  /** …and dents closed when at most this share of all inside is table then. */
  thingDent: 0.02,
  /** Radius of the largest circle inside, relative to √area: whole pieces ≥ 0.23, letters on a box 0.13–0.19. */
  thick: 0.2,
  /** …narrower than 2 × this (× a piece's side): a strip, not a piece. */
  strip: 0.06,
};

/** Local colour range: the largest over R, G, B of (max − min) over ± `reach` px, after a 3 × 3 mean when `blur`. */
export function colourRange(cv: Cv, img: Pick<SmallRgb, 'width' | 'height' | 'rgb'>, reach: number, blur: boolean): Uint8Array {
  const { width: w, height: h, rgb } = img;
  return withScope((sc) => {
    const m = sc.keep(new cv.Mat(h, w, cv.CV_8UC3));
    m.data.set(rgb);
    if (blur) cv.blur(m, m, new cv.Size(3, 3));
    const k = sc.keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(2 * reach + 1, 2 * reach + 1)));
    const range = sc.keep(new cv.Mat());
    cv.morphologyEx(m, range, cv.MORPH_GRADIENT, k);
    const rd: Uint8Array = range.data;
    const out = new Uint8Array(w * h);
    for (let p = 0, q = 0; p < out.length; p++, q += 3) {
      const a = rd[q]!;
      const b = rd[q + 1]!;
      const c = rd[q + 2]!;
      out[p] = a > b ? (a > c ? a : c) : b > c ? b : c;
    }
    return out;
  });
}

export interface SmoothTable {
  /** Edge range (colourRange). */
  range: Uint8Array;
  /** 1: the table for sure: reached from the table without crossing an edge. */
  table: Uint8Array;
  /** Share of the table-coloured pixels it covers: high on a smooth table, low on a grainy one. */
  share: number;
}

/**
 * The table by its edges alone: the smooth area (range ≤ tableLevel) that holds most table-coloured pixels, and every other big one
 * of the same colour (the table inside a frame, or cut off by the built puzzle). `isTable`: a pixel has the table's colour;
 * `isShade`: it is table in a shadow.
 */
export function smoothTable(
  cv: Cv,
  img: SmallRgb,
  allowed: Uint8Array,
  isTable: (p: number) => boolean,
  isShade: (p: number) => boolean,
  piecePx: number,
): SmoothTable | null {
  const { width: w, height: h } = img;
  const n = w * h;
  const range = colourRange(cv, img, SURF.reach, true);
  return withScope((sc) => {
    const plain = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const pd: Uint8Array = plain.data;
    for (let p = 0; p < n; p++) pd[p] = allowed[p] && range[p]! <= SURF.tableLevel ? 255 : 0;
    const labM = sc.keep(new cv.Mat());
    const nl: number = cv.connectedComponents(plain, labM, 4, cv.CV_32S);
    const lab: Int32Array = labM.data32S;
    // Every third pixel: how many each area has, and how many of them are table-coloured or shaded table.
    const size = new Float64Array(nl);
    const votes = new Float64Array(nl);
    const shade = new Float64Array(nl);
    let all = 0;
    for (let p = 0; p < n; p += 3) {
      if (!allowed[p]) continue;
      const l = lab[p]!;
      size[l]!++;
      if (isTable(p)) {
        all++;
        if (l) votes[l]!++;
      } else if (isShade(p)) shade[l]!++;
    }
    let best = 0;
    for (let i = 1; i < nl; i++) if (votes[i]! > (best ? votes[best]! : 0)) best = i;
    if (!best) return null;
    const part = new Uint8Array(nl);
    part[best] = 1;
    const more: number[] = [];
    for (let i = 1; i < nl; i++) if (i !== best && 3 * size[i]! >= SURF.tableMin * piecePx && votes[i]! + shade[i]! >= SURF.tableVotes * size[i]!) more.push(i);
    if (more.length) {
      const steps = areaSteps(
        img,
        lab,
        nl,
        (i) => i === best,
        (i) => more.includes(i),
        Math.sqrt(piecePx),
      );
      for (const i of more) if ((steps.get(i)?.tint ?? 1) <= SURF.tableTint) part[i] = 1;
    }
    const table = new Uint8Array(n);
    for (let p = 0; p < n; p++) table[p] = part[lab[p]!]!;
    let held = 0;
    for (let i = 1; i < nl; i++) if (part[i]) held += votes[i]!;
    return { range, table, share: held / Math.max(1, all) };
  });
}

/**
 * The colour of numbered areas against the table near each (within two piece sides of its box, further when there is none):
 * `shade` the relative brightness, `tint` the largest relative difference between two channels.
 */
function areaSteps(
  img: Pick<SmallRgb, 'width' | 'height' | 'rgb'>,
  lab: Int32Array,
  nl: number,
  isTable: (i: number) => boolean,
  wanted: (i: number) => boolean,
  side: number,
): Map<number, { tint: number; shade: number }> {
  const { width: w, height: h, rgb } = img;
  const S = 16;
  const gw = Math.ceil(w / S);
  const gh = Math.ceil(h / S);
  // Sums of R, G, B and the number of pixels: the table's per grid cell, the areas' with their boxes.
  const T = new Float64Array(gw * gh * 4);
  const kind = Uint8Array.from({ length: nl }, (_, i) => (i === 0 ? 0 : isTable(i) ? 1 : wanted(i) ? 2 : 0));
  const areas = new Map<number, { sum: number[]; x0: number; y0: number; x1: number; y1: number }>();
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      const p = y * w + x;
      const i = lab[p]!;
      if (!kind[i]) continue;
      if (kind[i] === 1) {
        const g = (((y / S) | 0) * gw + ((x / S) | 0)) * 4;
        for (let k = 0; k < 3; k++) T[g + k]! += rgb[p * 3 + k]!;
        T[g + 3]!++;
        continue;
      }
      let a = areas.get(i);
      if (!a) areas.set(i, (a = { sum: [0, 0, 0, 0], x0: x, y0: y, x1: x, y1: y }));
      for (let k = 0; k < 3; k++) a.sum[k]! += rgb[p * 3 + k]!;
      a.sum[3]!++;
      a.x0 = Math.min(a.x0, x);
      a.x1 = Math.max(a.x1, x);
      a.y1 = y;
    }
  const out = new Map<number, { tint: number; shade: number }>();
  for (const [i, a] of areas) {
    const near = [0, 0, 0, 0];
    for (let r = 2 * side; near[3]! < 50 && r < 2 * (w + h); r *= 2) {
      near.fill(0);
      for (let gy = Math.max(0, Math.floor((a.y0 - r) / S)); gy <= Math.min(gh - 1, Math.floor((a.y1 + r) / S)); gy++)
        for (let gx = Math.max(0, Math.floor((a.x0 - r) / S)); gx <= Math.min(gw - 1, Math.floor((a.x1 + r) / S)); gx++)
          for (let k = 0; k < 4; k++) near[k]! += T[(gy * gw + gx) * 4 + k]!;
    }
    if (!near[3]) continue;
    const d = [0, 1, 2].map((k) => a.sum[k]! / a.sum[3]! / (near[k]! / near[3]!) - 1);
    out.set(i, {
      tint: Math.max(Math.abs(d[0]! - d[1]!), Math.abs(d[2]! - d[1]!), Math.abs(d[0]! - d[2]!)),
      shade: (d[0]! + 2 * d[1]! + d[2]!) / 4,
    });
  }
  return out;
}

export interface SurfaceInput {
  /** The table's area: 1 = may be looked at (on the table, no marker card). */
  allowed: Uint8Array;
  /** The table for sure (smoothTable). */
  smooth: SmoothTable;
  /** Pixels of pieces and objects already found: left alone. */
  taken: Uint8Array;
  /** A piece's top face (px). */
  piecePx: number;
}

interface Core {
  px: number[];
  /** It joins the table at some level tried (a weak spot in its edge, or table under a lamp). */
  joins: boolean;
}

const TABLE = -1;
const OTHER = -2;

/** The insides of pieces (step 2). */
function joinUp(w: number, h: number, o: SurfaceInput): Core[] {
  const n = w * h;
  const { allowed, taken, piecePx } = o;
  const { range, table } = o.smooth;
  const maxL = SURF.maxLevel;
  const use = (p: number) => allowed[p] && !taken[p] && !table[p] && range[p]! <= maxL;
  // Pixels in order of roughness (bucket sort). `rank`: a pixel's place in it + 1, 0 = not used.
  const start = new Int32Array(maxL + 2);
  for (let p = 0; p < n; p++) if (use(p)) start[range[p]! + 1]!++;
  for (let l = 0; l <= maxL; l++) start[l + 1]! += start[l]!;
  const total = start[maxL + 1]!;
  const order = new Int32Array(total);
  const rank = new Int32Array(n);
  const at = start.slice();
  for (let p = 0; p < n; p++)
    if (use(p)) {
      const i = at[range[p]!]!++;
      order[i] = p;
      rank[p] = i + 1;
    }
  // Union–find over places in the order; `size` at the roots; `closed`: joined the table, or bigger than a piece.
  const parent = new Int32Array(total);
  const size = new Int32Array(total);
  const closed = new Uint8Array(total);
  const joined = new Uint8Array(total);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[i] !== r) {
      const q = parent[i]!;
      parent[i] = r;
      i = q;
    }
    return r;
  };
  const minCore = SURF.coreMin * piecePx;
  const maxCore = SURF.coreMax * piecePx;
  const found: Array<{ seed: number; end: number }> = [];
  // An inside about to join the table, or more than one piece holds: kept as it is now (before place i).
  const keep = (r: number, i: number) => {
    if (!closed[r] && size[r]! >= minCore) found.push({ seed: r, end: i });
    closed[r] = 1;
  };
  const join = (a: number, b: number, i: number): number => {
    if (size[a]! < size[b]!) [a, b] = [b, a];
    const sum = size[a]! + size[b]!;
    if (closed[a] || closed[b] || sum > maxCore) {
      if (size[b]! >= minCore) {
        keep(b, i);
        keep(a, i);
      } else if (closed[b]) keep(a, i);
      closed[a] = 1;
    }
    parent[b] = a;
    size[a] = sum;
    if (joined[b]) joined[a] = 1;
    return a;
  };
  for (let i = 0; i < total; i++) {
    const p = order[i]!;
    parent[i] = i;
    size[i] = 1;
    let r = i;
    const x = p % w;
    let atTable = false;
    for (let k = 0; k < 4; k++) {
      const q = k === 0 ? (x > 0 ? p - 1 : -1) : k === 1 ? (x < w - 1 ? p + 1 : -1) : k === 2 ? p - w : p + w;
      if (q < 0 || q >= n) continue;
      const j = rank[q]! - 1;
      if (j < 0) {
        if (table[q]) atTable = true;
      } else if (j < i) {
        const t = find(j);
        if (t !== r) r = join(t, r, i);
      }
    }
    if (atTable) {
      keep(r, i);
      joined[r] = 1;
    }
  }
  // An edge all round at any level: never joined anything.
  for (let k = 0; k < total; k++) if (parent[k] === k) keep(k, total);
  // Each inside as it was when it was kept: what its seed reaches over pixels joined before then.
  const seen = new Uint8Array(total);
  const cores: Core[] = [];
  for (const f of found) {
    if (seen[f.seed]) continue;
    const px = [order[f.seed]!];
    seen[f.seed] = 1;
    const go = (q: number) => {
      const j = rank[q]! - 1;
      if (j >= 0 && j < f.end && !seen[j]) {
        seen[j] = 1;
        px.push(q);
      }
    };
    for (let k = 0; k < px.length; k++) {
      const p = px[k]!;
      const x = p % w;
      if (x > 0) go(p - 1);
      if (x < w - 1) go(p + 1);
      if (p >= w) go(p - w);
      if (p + w < n) go(p + w);
    }
    if (px.length < minCore || px.length > maxCore) continue;
    cores.push({ px, joins: joined[find(f.seed)] === 1 });
  }
  return cores;
}

/** Brightness of the table near each pixel (mean of the table's pixels within ~ `r` px), on a 1/8 grid. */
function tableBrightness(img: SmallRgb, table: Uint8Array, r: number): (x: number, y: number) => number {
  const { width: w, height: h, rgb } = img;
  const S = 8;
  const gw = Math.ceil(w / S);
  const gh = Math.ceil(h / S);
  const sum = new Float64Array(gw * gh);
  const cnt = new Float64Array(gw * gh);
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      const p = y * w + x;
      if (!table[p]) continue;
      const g = (y >> 3) * gw + (x >> 3);
      sum[g]! += (rgb[p * 3]! + 2 * rgb[p * 3 + 1]! + rgb[p * 3 + 2]!) / 4;
      cnt[g]!++;
    }
  const blur = (a: Float64Array, k: number): Float64Array => {
    const t = new Float64Array(gw * gh);
    const o = new Float64Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      let s = 0;
      for (let x = 0; x < Math.min(k, gw); x++) s += a[y * gw + x]!;
      for (let x = 0; x < gw; x++) {
        if (x + k < gw) s += a[y * gw + x + k]!;
        if (x - k - 1 >= 0) s -= a[y * gw + x - k - 1]!;
        t[y * gw + x] = s;
      }
    }
    for (let x = 0; x < gw; x++) {
      let s = 0;
      for (let y = 0; y < Math.min(k, gh); y++) s += t[y * gw + x]!;
      for (let y = 0; y < gh; y++) {
        if (y + k < gh) s += t[(y + k) * gw + x]!;
        if (y - k - 1 >= 0) s -= t[(y - k - 1) * gw + x]!;
        o[y * gw + x] = s;
      }
    }
    return o;
  };
  const out = new Float64Array(gw * gh);
  for (let k = Math.max(1, Math.round(r / S)); ; k *= 2) {
    const a = blur(sum, k);
    const b = blur(cnt, k);
    let open = 0;
    for (let g = 0; g < out.length; g++) {
      if (out[g]) continue;
      if (b[g]! > 0) out[g] = a[g]! / b[g]!;
      else open++;
    }
    if (!open || k > Math.max(gw, gh)) break;
  }
  return (x, y) => out[(y >> 3) * gw + (x >> 3)]!;
}

export interface Surfaces {
  /** The pixels of each piece found (small image, y × width + x). */
  pieces: number[][];
  /** 1: table for sure: the smooth table, and patches of table under a lamp that joined it. */
  table: Uint8Array;
  relief: (p: number) => number;
}

/** Pale pieces the finder left on the table (steps 1–4). */
export function pieceSurfaces(img: SmallRgb, o: SurfaceInput): Surfaces {
  const { width: w, height: h, rgb, minY } = img;
  const n = w * h;
  const { allowed, taken, piecePx } = o;
  const { range, table } = o.smooth;
  const cores = joinUp(w, h, o);
  // Step 3: grow. Labels: core index + 1, TABLE, OTHER; 0 = undecided.
  const side = Math.sqrt(piecePx);
  const refAt = tableBrightness(img, table, 0.8 * side);
  const label = new Int32Array(n);
  for (let p = 0; p < n; p++) label[p] = !allowed[p] || taken[p] ? OTHER : table[p] ? TABLE : 0;
  cores.forEach((c, i) => {
    for (const p of c.px) label[p] = i + 1;
  });
  const relief = (p: number): number => {
    const v = Math.round(2 * (refAt(p % w, (p / w) | 0) - minY[p]!) + range[p]!);
    return v < 0 ? 0 : v > 255 ? 255 : v;
  };
  // A pixel waits at its relief (or the highest crossed on the way), with the side it was reached from: p × 4 + side.
  const buckets: number[][] = Array.from({ length: 256 }, () => []);
  const from = [1, -1, w, -w];
  const wait = (p: number, d: number, at: number) => {
    const v = relief(p);
    buckets[v > at ? v : at]!.push(4 * p + d);
  };
  const spread = (p: number, at: number) => {
    const x = p % w;
    if (x > 0 && !label[p - 1]) wait(p - 1, 0, at);
    if (x < w - 1 && !label[p + 1]) wait(p + 1, 1, at);
    if (p >= w && !label[p - w]) wait(p - w, 2, at);
    if (p + w < n && !label[p + w]) wait(p + w, 3, at);
  };
  // It starts next to the table and the insides.
  const grows = (q: number) => label[q] === TABLE || label[q]! > 0;
  for (let p = 0; p < n; p++) {
    if (label[p]) continue;
    const x = p % w;
    if (x < w - 1 && grows(p + 1)) wait(p, 0, 0);
    if (x > 0 && grows(p - 1)) wait(p, 1, 0);
    if (p + w < n && grows(p + w)) wait(p, 2, 0);
    if (p >= w && grows(p - w)) wait(p, 3, 0);
  }
  for (let b = 0; b < 256; b++) {
    const B = buckets[b]!;
    for (let i = 0; i < B.length; i++) {
      const p = B[i]! >> 2;
      if (label[p]) continue;
      label[p] = label[p + from[B[i]! & 3]!]!;
      spread(p, b);
    }
    buckets[b] = [];
  }
  // Step 4: size, shape, edge and colour.
  const boxes = cores.map(() => [w, h, -1, -1]);
  for (let p = 0; p < n; p++) {
    const l = label[p]!;
    if (l <= 0) continue;
    const b = boxes[l - 1]!;
    const x = p % w;
    const y = (p / w) | 0;
    if (x < b[0]!) b[0] = x;
    if (y < b[1]!) b[1] = y;
    if (x > b[2]!) b[2] = x;
    if (y > b[3]!) b[3] = y;
  }
  const tableNear = (p: number) => label[p] === TABLE && relief(p) <= SURF.plain;
  const edged = (m: Shape) => m.b10 >= SURF.rim10 && m.b50 >= SURF.rim50;
  // A patch without a real edge round it is table under a lamp, or part of another plain thing.
  const shapes: Array<Shape | null> = cores.map((_, i) => {
    const m = outline([i + 1], boxes[i]!, label, w, h, relief, piecePx);
    return m && edged(m) ? m : null;
  });
  const becomes = shapes.map((m, i) => (m ? i + 1 : cores[i]!.joins ? TABLE : OTHER));
  for (let p = 0; p < n; p++) if (label[p]! > 0) label[p] = becomes[label[p]! - 1]!;
  const openShare = (m: Shape): number => {
    let all = 0;
    let t = 0;
    for (const [l, k] of m.touches) {
      all += k;
      if ((l > 0 ? becomes[l - 1] : l) === TABLE) t += k;
    }
    return t / Math.max(1, all);
  };
  // Two insides that share a border and are one piece's size together: one piece with a narrow waist.
  const side2 = SURF.joinBorder * side;
  const groups = cores.map((_, i) => [i]);
  const byArea = shapes.map((m, i) => ({ i, a: m ? m.area : 0 })).filter((e) => e.a > 0);
  byArea.sort((u, v) => u.a - v.a);
  for (const { i } of byArea) {
    if (!groups[i]!.length) continue;
    let best: { j: number; m: Shape; b: number[] } | null = null;
    for (const [l, len] of shapes[i]!.touches) {
      const j = l - 1;
      if (j === i || j < 0 || !shapes[j] || !groups[j]!.length || len < side2) continue;
      if (shapes[i]!.area + shapes[j]!.area > SURF.joinAreaMax * piecePx) continue;
      const b = [
        Math.min(boxes[i]![0]!, boxes[j]![0]!),
        Math.min(boxes[i]![1]!, boxes[j]![1]!),
        Math.max(boxes[i]![2]!, boxes[j]![2]!),
        Math.max(boxes[i]![3]!, boxes[j]![3]!),
      ];
      const m = outline(
        [...groups[i]!, ...groups[j]!].map((k) => k + 1),
        b,
        label,
        w,
        h,
        relief,
        piecePx,
      );
      if (!m || !edged(m) || m.solidity < SURF.solidityMin || m.aspect > SURF.aspectMax) continue;
      if (!best || len > shapes[i]!.touches.get(best.j + 1)!) best = { j, m, b };
    }
    if (!best) continue;
    // j takes i in.
    groups[best.j] = [...groups[best.j]!, ...groups[i]!];
    groups[i] = [];
    boxes[best.j] = best.b;
    shapes[best.j] = best.m;
    shapes[i] = null;
  }
  const known = table.slice();
  cores.forEach((c, i) => {
    if (becomes[i] === TABLE) for (const p of c.px) known[p] = 1;
  });
  const pieces: number[][] = [];
  groups.forEach((g, i) => {
    const m = shapes[i];
    if (!g.length || !m) return;
    const rel = m.area / piecePx;
    if (rel < SURF.areaMin || rel > SURF.areaMax) return;
    if (m.solidity < SURF.solidityMin || m.solidity > SURF.solidityMax || m.aspect > SURF.aspectMax) return;
    const inside = g.flatMap((k) => cores[k]!.px);
    const shift = colourStep(inside, m, tableNear, rgb, w);
    if (shift < SURF.minShift) return;
    if (shift < SURF.faint && inside.length < SURF.faintCore * m.area) return;
    if (openShare(m) < SURF.openMin) return;
    const px: number[] = [];
    for (let q = 0; q < m.mask.length; q++) if (m.mask[q]) px.push((m.y0 + ((q / m.bw) | 0)) * w + m.x0 + (q % m.bw));
    pieces.push(px);
  });
  return { pieces, table: known, relief };
}

/** Where the table flows to over pixels with a relief of at most SURF.wall (1): it stops at a wall, the dark cut line round a piece. */
export function tableFlow(w: number, h: number, table: Uint8Array, blocked: (p: number) => boolean, relief: (p: number) => number): Uint8Array {
  const n = w * h;
  const flow = new Uint8Array(n);
  for (let p = 0; p < n; p++) if (table[p] && !blocked(p)) flow[p] = 1;
  const seen = flow.slice();
  const list: number[] = [];
  const go = (q: number) => {
    if (seen[q]) return;
    seen[q] = 1;
    if (blocked(q) || relief(q) > SURF.wall) return;
    flow[q] = 1;
    list.push(q);
  };
  // It starts next to the table.
  const open = (q: number) => flow[q] === 1 && table[q] === 1;
  for (let p = 0; p < n; p++) {
    if (seen[p]) continue;
    const x = p % w;
    if ((x > 0 && open(p - 1)) || (x < w - 1 && open(p + 1)) || (p >= w && open(p - w)) || (p + w < n && open(p + w))) go(p);
  }
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    const x = p % w;
    if (x > 0) go(p - 1);
    if (x < w - 1) go(p + 1);
    if (p >= w) go(p - w);
    if (p + w < n) go(p + w);
  }
  return flow;
}

/**
 * What the table can't flow into (tableFlow): dark or busy pieces the finder lost (in a lamp's shine, in a shadow), whose inside
 * is not smooth. Lists of pixels, from about a piece to a few touching ones. Strips (the cut sides and shadows left round the
 * pieces already found) are opened away.
 */
export function closedAreas(cv: Cv, w: number, h: number, flow: Uint8Array, blocked: (p: number) => boolean, piecePx: number): number[][] {
  const n = w * h;
  const m = withScope((sc) => {
    const a = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const d: Uint8Array = a.data;
    for (let p = 0; p < n; p++) d[p] = flow[p] || blocked(p) ? 0 : 255;
    const r = Math.max(1, Math.round(SURF.strip * Math.sqrt(piecePx)));
    const k = sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)));
    cv.morphologyEx(a, a, cv.MORPH_OPEN, k);
    return a.data.slice() as Uint8Array;
  });
  const out: number[][] = [];
  for (let s = 0; s < n; s++) {
    if (!m[s]) continue;
    const px = [s];
    m[s] = 0;
    for (let i = 0; i < px.length; i++) {
      const p = px[i]!;
      const x = p % w;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w])
        if (q >= 0 && q < n && m[q]) {
          m[q] = 0;
          px.push(q);
        }
    }
    if (px.length >= SURF.closedMin * piecePx && px.length <= SURF.closedMax * piecePx && solidMiddle(cv, px, w)) out.push(px);
  }
  return out;
}

/**
 * Marks a built area or an object in `mask`: what lies inside its outline (small-image px), but not the open table a frame has in
 * it, with the loose pieces lying there.
 */
export function markBuilt(cv: Cv, mask: Uint8Array, o: Vec2[], table: Uint8Array, w: number, h: number, piecePx: number): void {
  const b = polygonBox(o, w, h);
  if (!b) return;
  const { m, x0, y0, bw, bh } = b;
  const at = (q: number) => (y0 + Math.floor(q / bw)) * w + x0 + (q % bw);
  let open = 0;
  for (let q = 0; q < m.length; q++) if (m[q] && table[at(q)]) open++;
  if (open >= SURF.tableMin * piecePx)
    withScope((sc) => {
      const t = sc.keep(new cv.Mat(bh, bw, cv.CV_8UC1));
      const d: Uint8Array = t.data;
      for (let q = 0; q < m.length; q++) d[q] = m[q] && table[at(q)] ? 255 : 0;
      const contours = sc.keep(new cv.MatVector());
      cv.findContours(t, contours, sc.keep(new cv.Mat()), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      const holes: Vec2[][] = [];
      for (let i = 0; i < contours.size(); i++) {
        const c = sc.keep(contours.get(i));
        if (cv.contourArea(c) < SURF.tableMin * piecePx) continue;
        const v: Int32Array = c.data32S;
        holes.push(Array.from({ length: v.length / 2 }, (_, k) => [v[2 * k]!, v[2 * k + 1]!] as Vec2));
      }
      const hole = new Uint8Array(m.length);
      fillPolygons(hole, bw, bh, holes);
      for (let q = 0; q < m.length; q++) if (hole[q]) m[q] = 0;
    });
  for (let q = 0; q < m.length; q++) if (m[q]) mask[at(q)] = 1;
}

/** The plain things on the table (plainThings). Points in px of the small image. */
export interface PlainThings {
  /** The number of the one that a point belongs to, with the sides of a box and its pictures: 0 = none. */
  at: (x: number, y: number) => number;
  /** The same number for all that touch each other: the front of a box and its sides can be plain things of their own. */
  group: (thing: number) => number;
  /** An outline round each, with what lies on it (px of the small image). */
  outlines: Vec2[][];
}

/**
 * Plain things lying on the table: a box, a lid, a tray, a sheet of paper.
 * Such a surface is smooth, bigger than a piece, another colour than the table near it, and most of its border away from the
 * pieces (`pieces`) is a colour step. A lamp's shine has no steps round it, and table shut in by a built puzzle has the
 * table's colour. Null when there is none. Worked out at half the size: a thing is bigger than a piece. `flow`: where the table
 * flows to (tableFlow).
 */
export function plainThings(
  cv: Cv,
  img: SmallRgb,
  smooth: SmoothTable,
  allowed: Uint8Array,
  pieces: Uint8Array,
  piecePx: number,
  flow: Uint8Array,
): PlainThings | null {
  const w = img.width >> 1;
  const h = img.height >> 1;
  const n = w * h;
  const area1 = piecePx / 4;
  const side = Math.sqrt(area1);
  // The 2 × 2 px of each half-size pixel: may be looked at, touched by a piece, the strongest edge, table.
  const free = new Uint8Array(n);
  const onPiece = new Uint8Array(n);
  const range = new Uint8Array(n);
  const table = new Uint8Array(n);
  const flows = new Uint8Array(n);
  const rgb = new Uint8Array(n * 3);
  for (let y = 0, p = 0; y < h; y++)
    for (let x = 0; x < w; x++, p++) {
      const a = 2 * y * img.width + 2 * x;
      const b = a + img.width;
      free[p] = allowed[a]! & allowed[a + 1]! & allowed[b]! & allowed[b + 1]!;
      onPiece[p] = pieces[a]! | pieces[a + 1]! | pieces[b]! | pieces[b + 1]!;
      range[p] = Math.max(smooth.range[a]!, smooth.range[a + 1]!, smooth.range[b]!, smooth.range[b + 1]!);
      table[p] = smooth.table[a]!;
      flows[p] = flow[a]! | flow[a + 1]! | flow[b]! | flow[b + 1]!;
    }
  const lab = withScope((sc) => {
    // Smooth patches: those that are mostly smooth table are table.
    const flat = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const fd: Uint8Array = flat.data;
    for (let p = 0; p < n; p++) fd[p] = free[p] && !onPiece[p] && range[p]! <= SURF.thingLevel ? 255 : 0;
    const labM = sc.keep(new cv.Mat());
    const stM = sc.keep(new cv.Mat());
    const nl: number = cv.connectedComponentsWithStats(flat, labM, stM, sc.keep(new cv.Mat()), 4, cv.CV_32S);
    const st: Int32Array = stM.data32S;
    const area = Array.from({ length: nl }, (_, i) => st[i * 5 + 4]!);
    const lab: Int32Array = labM.data32S.slice();
    const votes = new Float64Array(nl);
    for (let p = 0; p < n; p++) if (table[p]) votes[lab[p]!]!++;
    const isTable = (i: number) => i > 0 && votes[i]! >= 0.5 * area[i]!;
    const big = Uint8Array.from({ length: nl }, (_, i) => (i > 0 && area[i]! >= SURF.thingMin * area1 && !isTable(i) ? 1 : 0));
    if (!big.includes(1)) return null;
    const m = sc.keep(new cv.Mat(img.height, img.width, cv.CV_8UC3));
    m.data.set(img.rgb);
    cv.resize(m, m, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    rgb.set(m.data);
    const steps = areaSteps({ width: w, height: h, rgb }, lab, nl, isTable, (i) => big[i] === 1, side);
    // Every patch grows to its edges.
    for (let p = 0; p < n; p++) if (lab[p] && area[lab[p]!]! < SURF.coreMin * area1) lab[p] = 0;
    growAll(w, h, lab, (p) => !free[p] || onPiece[p] === 1, range);
    // Colour steps over ± 4 px (of the full-size image) without its grain, and the pixels close to a piece.
    cv.blur(m, m, new cv.Size(3, 3));
    const g = sc.keep(new cv.Mat());
    cv.morphologyEx(m, g, cv.MORPH_GRADIENT, sc.keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5))));
    const pm = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    pm.data.set(onPiece);
    cv.dilate(pm, pm, sc.keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9))));
    // Views of OpenCV's memory: taken after its last allocation here (they go dead when it grows).
    const step: Uint8Array = g.data;
    const close: Uint8Array = pm.data;
    const all = new Float64Array(nl);
    const hard = new Float64Array(nl);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        const i = lab[p]!;
        if (!big[i] || close[p]) continue;
        for (const q of [p - 1, p + 1, p - w, p + w]) {
          if (lab[q] === i || (!lab[q] && free[q])) continue;
          all[i]!++;
          if (!free[q] || Math.max(step[p * 3]!, step[p * 3 + 1]!, step[p * 3 + 2]!) >= SURF.thingStep) hard[i]!++;
        }
      }
    const thing = new Uint8Array(nl);
    for (let i = 1; i < nl; i++) {
      if (!big[i] || hard[i]! < SURF.thingBorder * side || hard[i]! < 0.5 * all[i]!) continue;
      const k = steps.get(i);
      // Brighter, not darker: a hand's or the phone's shadow is table, however deep.
      if (k && (k.tint >= SURF.thingTint || k.shade >= SURF.thingShade)) thing[i] = 1;
    }
    if (!thing.includes(1)) return null;
    // The other smooth areas in the table's own tint, darker or brighter, are table where it could not flow to: in a shadow with a hard
    // edge, on the other side of a box that lies across the photo.
    const more = Uint8Array.from({ length: nl }, (_, i) => (big[i] && !thing[i] && (steps.get(i)?.tint ?? 1) < SURF.thingTint ? 1 : 0));
    for (let p = 0; p < n; p++) {
      const i = lab[p]!;
      if (thing[i]) continue;
      if (more[i]) flows[p] = 1;
      lab[p] = 0;
    }
    return lab;
  });
  if (!lab) return null;
  const { whole, isTable } = wholeThings(cv, { width: w, height: h, rgb }, lab, { free, onPiece, flows, piecePx: area1 });
  return {
    at: (x, y) => whole[Math.min(h - 1, y >> 1) * w + Math.min(w - 1, x >> 1)]!,
    group: joinTouching(w, h, whole),
    outlines: thingOutlines(cv, w, h, whole, isTable, area1).map((o) => o.map(([x, y]) => [2 * x + 0.5, 2 * y + 0.5])),
  };
}

/** Connected areas of the marked pixels: the number of each pixel's area (0 = none), and how many pixels each has. */
function areasOf(cv: Cv, w: number, h: number, marked: (p: number) => boolean): { lab: Int32Array; size: number[] } {
  return withScope((sc) => {
    const m = sc.keep(new cv.Mat(h, w, cv.CV_8UC1));
    const d: Uint8Array = m.data;
    for (let p = 0; p < d.length; p++) d[p] = marked(p) ? 255 : 0;
    const lab = sc.keep(new cv.Mat());
    const stats = sc.keep(new cv.Mat());
    const n: number = cv.connectedComponentsWithStats(m, lab, stats, sc.keep(new cv.Mat()), 4, cv.CV_32S);
    const st: Int32Array = stats.data32S;
    return { lab: lab.data32S.slice(), size: Array.from({ length: n }, (_, i) => (i ? st[i * 5 + 4]! : 0)) };
  });
}

/**
 * The plain things (`plain`: their numbers) with all that belongs to them (SURF.thingMost …): the box round a plain front, with its sides, its
 * letters and its picture. `free`: may be looked at; `onPiece`: an outline; `flows`: the table flows there, which it also does over printed
 * sky in its own colour. And which pixels are the table round them.
 */
function wholeThings(
  cv: Cv,
  img: Pick<SmallRgb, 'width' | 'height' | 'rgb'>,
  plain: Int32Array,
  o: { free: Uint8Array; onPiece: Uint8Array; flows: Uint8Array; piecePx: number },
): { whole: Int32Array; isTable: (p: number) => boolean } {
  const { width: w, height: h } = img;
  const n = w * h;
  const { free, onPiece, flows, piecePx } = o;
  const side = Math.sqrt(piecePx);
  // The table is the largest area it flows over; others may be shut in by a thing.
  const open = areasOf(cv, w, h, (p) => flows[p] === 1 && !plain[p]);
  const table = open.size.reduce((best, size, i) => (size > open.size[best]! ? i : best), 0);
  const other = areasOf(cv, w, h, (p) => free[p] === 1 && !plain[p] && !flows[p]);
  const border = new Float64Array(open.size.length);
  const by = open.size.map(() => new Map<number, number>());
  for (let y = 0, p = 0; y < h; y++)
    for (let x = 0; x < w; x++, p++) {
      const i = open.lab[p]!;
      if (!i || i === table) continue;
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ] as const) {
        const q = p + dy * w + dx;
        if (x + dx < 0 || x + dx >= w || y + dy < 0 || y + dy >= h || open.lab[q] === i) continue;
        // (There is an edge between the two.)
        let thing = 0;
        for (let k = 1; k <= 6 && !thing; k++) {
          const u = x + k * dx;
          const v = y + k * dy;
          if (u >= 0 && u < w && v >= 0 && v < h) thing = plain[v * w + u]!;
        }
        if (thing) by[i]!.set(thing, (by[i]!.get(thing) ?? 0) + 1);
        if (thing || !other.lab[q] || other.size[other.lab[q]!]! >= SURF.thingSmall * piecePx) border[i]!++;
      }
    }
  const steps = areaSteps(
    img,
    open.lab,
    open.size.length,
    (i) => i === table,
    (i) => by[i]!.size > 0,
    side,
  );
  const most = (votes: Map<number, number>) => [...votes].sort((a, b) => b[1] - a[1])[0]![0];
  const thingOf = by.map((votes, i) => {
    if (!votes.size) return 0;
    const share = [...votes.values()].reduce((a, b) => a + b, 0) / border[i]!;
    const own = (steps.get(i)?.tint ?? 0) >= SURF.thingShutTint && open.size[i]! <= SURF.thingShutArea * open.size[table]!;
    return share >= SURF.thingShut && own ? most(votes) : 0;
  });
  const whole = plain.slice();
  for (let p = 0; p < n; p++) if (!whole[p]) whole[p] = thingOf[open.lab[p]!]!;
  // What the table can't flow to beside these.
  const beside = areasOf(cv, w, h, (p) => free[p] === 1 && !onPiece[p] && (whole[p]! > 0 || !open.lab[p]));
  const held = beside.size.map(() => new Map<number, number>());
  for (let p = 0; p < n; p++) if (whole[p] && beside.lab[p]) held[beside.lab[p]!]!.set(whole[p]!, (held[beside.lab[p]!]!.get(whole[p]!) ?? 0) + 1);
  const all = held.map((votes, i) => (votes.size && [...votes.values()].reduce((a, b) => a + b, 0) >= SURF.thingMost * beside.size[i]! ? most(votes) : 0));
  let ring: number[] = [];
  for (let p = 0; p < n; p++) {
    const i = beside.lab[p]!;
    if (whole[p]) !all[i] && ring.push(p);
    else if (all[i]) whole[p] = all[i]!;
  }
  for (let d = 0; d < SURF.thingReach * side && ring.length; d++) {
    const next: number[] = [];
    for (const p of ring) {
      const x = p % w;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w])
        if (q >= 0 && q < n && !whole[q] && beside.lab[q]) {
          whole[q] = whole[p]!;
          next.push(q);
        }
    }
    ring = next;
  }
  return { whole, isTable: (p) => open.lab[p] === table };
}

/** For each number in a map of areas, one number for all whose areas touch each other. */
function joinTouching(w: number, h: number, areas: Int32Array): (area: number) => number {
  const up = new Map<number, number>();
  const root = (a: number): number => (up.has(a) ? root(up.get(a)!) : a);
  const join = (a: number, b: number) => {
    if (b && a !== b && root(a) !== root(b)) up.set(root(a), root(b));
  };
  for (let y = 0, p = 0; y < h; y++)
    for (let x = 0; x < w; x++, p++) {
      const a = areas[p]!;
      if (!a) continue;
      if (x + 1 < w) join(a, areas[p + 1]!);
      if (y + 1 < h) join(a, areas[p + w]!);
    }
  return root;
}

/**
 * An outline round each thing: with what lies on it (an outline is a hole in it) and without strips that run off it. A box has no dents: they
 * are closed where no table is in them (a dark picture on it that may not be looked at).
 */
function thingOutlines(cv: Cv, w: number, h: number, whole: Int32Array, isTable: (p: number) => boolean, piecePx: number): Vec2[][] {
  const strip = Math.round(SURF.thingStrip * Math.sqrt(piecePx));
  // With a margin: beyond the photo's edge there is nothing, so a strip along it is as narrow as it looks.
  const pad = strip + 1;
  const W = w + 2 * pad;
  const outlines = withScope((sc) => {
    const m = sc.keep(cv.Mat.zeros(h + 2 * pad, W, cv.CV_8UC1));
    const d: Uint8Array = m.data;
    for (let p = 0; p < whole.length; p++) if (whole[p]) d[(Math.floor(p / w) + pad) * W + (p % w) + pad] = 255;
    const round = () => {
      const c = sc.keep(new cv.MatVector());
      cv.findContours(m, c, sc.keep(new cv.Mat()), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      return c;
    };
    cv.drawContours(m, round(), -1, new cv.Scalar(255), cv.FILLED);
    cv.morphologyEx(m, m, cv.MORPH_OPEN, sc.keep(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * strip + 1, 2 * strip + 1))));
    const contours = round();
    const out: Array<{ own: Vec2[]; hull: Vec2[] }> = [];
    const points = (c: { data32S: Int32Array }): Vec2[] => {
      const v = c.data32S;
      return Array.from({ length: v.length / 2 }, (_, k) => [v[2 * k]! - pad, v[2 * k + 1]! - pad]);
    };
    for (let i = 0; i < contours.size(); i++) {
      const c = sc.keep(contours.get(i));
      if (cv.contourArea(c) < SURF.thingMin * piecePx) continue;
      const a = sc.keep(new cv.Mat());
      const b = sc.keep(new cv.Mat());
      cv.approxPolyDP(c, a, 1.5, true);
      cv.convexHull(a, b, false, true);
      out.push({ own: points(a), hull: points(b) });
    }
    return out;
  });
  return outlines.map(({ own, hull }) => {
    const b = polygonBox(hull, w, h);
    let open = 0;
    let all = 0;
    if (b)
      for (let q = 0; q < b.m.length; q++) {
        if (!b.m[q]) continue;
        all++;
        if (isTable((b.y0 + Math.floor(q / b.bw)) * w + b.x0 + (q % b.bw))) open++;
      }
    return open <= SURF.thingDent * all ? hull : own;
  });
}

/** Every labelled area grows over the unlabelled pixels (0) that aren't blocked, smoothest first: they meet at the edges. */
function growAll(w: number, h: number, lab: Int32Array, blocked: (p: number) => boolean, range: Uint8Array): void {
  const n = w * h;
  const buckets: number[][] = Array.from({ length: 256 }, () => []);
  const go = (q: number, l: number, at: number) => {
    if (lab[q] || blocked(q)) return;
    lab[q] = l;
    buckets[Math.max(at, range[q]!)]!.push(q);
  };
  const spread = (p: number, at: number) => {
    const x = p % w;
    const l = lab[p]!;
    if (x > 0) go(p - 1, l, at);
    if (x < w - 1) go(p + 1, l, at);
    if (p >= w) go(p - w, l, at);
    if (p + w < n) go(p + w, l, at);
  };
  const seeds: number[] = [];
  for (let p = 0; p < n; p++) if (lab[p]) seeds.push(p);
  for (const p of seeds) spread(p, 0);
  for (let b = 0; b < 256; b++) {
    const B = buckets[b]!;
    for (let i = 0; i < B.length; i++) spread(B[i]!, b);
    buckets[b] = [];
  }
}

/** Whether an area is as thick somewhere as a piece's body (largest inscribed circle, SURF.thick): printed letters are not. */
export function solidMiddle(cv: Cv, px: number[], w: number): boolean {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = 0;
  let y1 = 0;
  for (const p of px) {
    const x = p % w;
    const y = (p / w) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const bw = x1 - x0 + 3;
  const bh = y1 - y0 + 3;
  const m = new Uint8Array(bw * bh);
  for (const p of px) m[(((p / w) | 0) - y0 + 1) * bw + (p % w) - x0 + 1] = 1;
  fill(m, bw, bh);
  let area = 0;
  for (let q = 0; q < m.length; q++) area += m[q]!;
  return withScope((sc) => {
    const a = sc.keep(new cv.Mat(bh, bw, cv.CV_8UC1));
    a.data.set(m);
    const d = sc.keep(new cv.Mat());
    cv.distanceTransform(a, d, cv.DIST_L2, 3);
    const far: Float32Array = d.data32F;
    let r = 0;
    for (let q = 0; q < far.length; q++) if (far[q]! > r) r = far[q]!;
    return r >= SURF.thick * Math.sqrt(area);
  });
}

/** The shape and border of one or more grown insides taken together. */
interface Shape {
  mask: Uint8Array;
  x0: number;
  y0: number;
  bw: number;
  bh: number;
  area: number;
  solidity: number;
  aspect: number;
  /** Border pixels it shares with each other label. */
  touches: Map<number, number>;
  b10: number;
  b50: number;
}

function outline(ids: number[], b: number[], label: Int32Array, w: number, h: number, relief: (p: number) => number, piecePx: number): Shape | null {
  const m = Math.round(0.35 * Math.sqrt(piecePx));
  const x0 = Math.max(0, b[0]! - m);
  const y0 = Math.max(0, b[1]! - m);
  const bw = Math.min(w, b[2]! + 1 + m) - x0;
  const bh = Math.min(h, b[3]! + 1 + m) - y0;
  if (bw <= 0 || bh <= 0 || bw * bh > 12 * piecePx) return null;
  const N = bw * bh;
  const mask = new Uint8Array(N);
  const [one] = ids;
  for (let y = 0, q = 0; y < bh; y++)
    for (let x = 0, p = (y0 + y) * w + x0; x < bw; x++, q++, p++) if (label[p] === one || (ids.length > 1 && ids.includes(label[p]!))) mask[q] = 1;
  fill(mask, bw, bh);
  let area = 0;
  const touches = new Map<number, number>();
  const edge: number[] = [];
  for (let q = 0; q < N; q++) {
    if (!mask[q]) continue;
    area++;
    const x = q % bw;
    let rim = false;
    for (const r of [x > 0 ? q - 1 : -1, x < bw - 1 ? q + 1 : -1, q - bw, q + bw]) {
      if (r >= 0 && r < N && mask[r]) continue;
      rim = true;
      const l = r >= 0 && r < N ? label[(y0 + ((r / bw) | 0)) * w + x0 + (r % bw)]! : OTHER;
      touches.set(l, (touches.get(l) ?? 0) + 1);
    }
    if (!rim) continue;
    let v = 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x0 + x + dx;
        const yy = y0 + ((q / bw) | 0) + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h) v = Math.max(v, relief(yy * w + xx));
      }
    edge.push(v);
  }
  if (!area) return null;
  edge.sort((u, v) => u - v);
  const pc = (f: number) => edge[Math.min(edge.length - 1, Math.floor(f * edge.length))]!;
  return { mask, x0, y0, bw, bh, area, ...shape(mask, bw, bh, area), touches, b10: pc(0.1), b50: pc(0.5) };
}

/**
 * Largest relative difference between a piece's inside and the table right round it (within a box of the image), in brightness or
 * between two channels; 0 when no table shows there.
 */
function colourStep(
  inside: number[],
  box: { x0: number; y0: number; bw: number; bh: number },
  isTable: (p: number) => boolean,
  rgb: Uint8Array,
  w: number,
): number {
  const T = [0, 0, 0, 0];
  const P = [0, 0, 0, 0];
  const add = (S: number[], p: number) => {
    S[0]! += rgb[p * 3]!;
    S[1]! += rgb[p * 3 + 1]!;
    S[2]! += rgb[p * 3 + 2]!;
    S[3]!++;
  };
  for (const p of inside) add(P, p);
  for (let y = 0; y < box.bh; y++)
    for (let x = 0; x < box.bw; x++) {
      const p = (box.y0 + y) * w + box.x0 + x;
      if (isTable(p)) add(T, p);
    }
  if (!T[3] || !P[3]) return 0;
  const d = [0, 1, 2].map((k) => P[k]! / P[3]! / (T[k]! / T[3]!) - 1);
  return Math.max(Math.abs(d[0]! + 2 * d[1]! + d[2]!) / 4, Math.abs(d[0]! - d[1]!), Math.abs(d[2]! - d[1]!), Math.abs(d[0]! - d[2]!));
}

/** Fills the holes of a 0/1 box image in place. */
function fill(m: Uint8Array, bw: number, bh: number): void {
  const N = bw * bh;
  const out = new Uint8Array(N);
  const st: number[] = [];
  const go = (q: number) => {
    if (!m[q] && !out[q]) {
      out[q] = 1;
      st.push(q);
    }
  };
  for (let x = 0; x < bw; x++) {
    go(x);
    go((bh - 1) * bw + x);
  }
  for (let y = 0; y < bh; y++) {
    go(y * bw);
    go(y * bw + bw - 1);
  }
  while (st.length) {
    const q = st.pop()!;
    const x = q % bw;
    if (x > 0) go(q - 1);
    if (x < bw - 1) go(q + 1);
    if (q >= bw) go(q - bw);
    if (q + bw < N) go(q + bw);
  }
  for (let q = 0; q < N; q++) if (!out[q]) m[q] = 1;
}

/** Solidity (area / convex hull) and the aspect of the smallest box round a 0/1 box image. */
function shape(m: Uint8Array, bw: number, bh: number, area: number): { solidity: number; aspect: number } {
  const pts: Array<[number, number]> = [];
  for (let y = 0; y < bh; y++) {
    let a = -1;
    let b = -1;
    for (let x = 0; x < bw; x++)
      if (m[y * bw + x]) {
        if (a < 0) a = x;
        b = x;
      }
    if (a >= 0) pts.push([a, y], [b + 1, y], [a, y + 1], [b + 1, y + 1]);
  }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: Array<[number, number]>) => {
    const r: Array<[number, number]> = [];
    for (const p of list) {
      while (r.length >= 2 && cross(r[r.length - 2]!, r[r.length - 1]!, p) <= 0) r.pop();
      r.push(p);
    }
    return r.slice(0, -1);
  };
  const H = half(pts).concat(half([...pts].reverse()));
  let A = 0;
  let bestA = Infinity;
  let aspect = 1;
  for (let i = 0; i < H.length; i++) {
    const a = H[i]!;
    const b = H[(i + 1) % H.length]!;
    A += a[0] * b[1] - b[0] * a[1];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const ux = (b[0] - a[0]) / L;
    const uy = (b[1] - a[1]) / L;
    let mn = Infinity;
    let mx = -Infinity;
    let hh = 0;
    for (const p of H) {
      const t = (p[0] - a[0]) * ux + (p[1] - a[1]) * uy;
      mn = Math.min(mn, t);
      mx = Math.max(mx, t);
      hh = Math.max(hh, Math.abs((p[1] - a[1]) * ux - (p[0] - a[0]) * uy));
    }
    if ((mx - mn) * hh < bestA) {
      bestA = (mx - mn) * hh;
      aspect = Math.max(mx - mn, hh) / Math.max(1e-6, Math.min(mx - mn, hh));
    }
  }
  return { solidity: area / Math.max(1, Math.abs(A) / 2), aspect };
}

// ---- Edges along an outline (small-image px) -------------------------------------------------------

/** The largest value within ± 2 px of a point. */
function peak(a: Uint8Array, x: number, y: number, w: number, h: number): number {
  const xi = Math.round(x);
  const yi = Math.round(y);
  let v = 0;
  for (let yy = Math.max(0, yi - 2); yy <= Math.min(h - 1, yi + 2); yy++)
    for (let xx = Math.max(0, xi - 2); xx <= Math.min(w - 1, xi + 2); xx++) if (a[yy * w + xx]! > v) v = a[yy * w + xx]!;
  return v;
}

/** Whether the mask holds a pixel within ± 3 px of a point. */
export function near(mask: Uint8Array, x: number, y: number, w: number, h: number): boolean {
  for (let yy = Math.max(0, Math.round(y) - 3); yy <= Math.min(h - 1, Math.round(y) + 3); yy++)
    for (let xx = Math.max(0, Math.round(x) - 3); xx <= Math.min(w - 1, Math.round(x) + 3); xx++) if (mask[yy * w + xx]) return true;
  return false;
}

/** Share of an outline without an edge (SURF.edge) within ± 2 px of it, looked at every pixel or so. */
export function softShare(o: Vec2[], range: Uint8Array, w: number, h: number): number {
  let n = 0;
  let soft = 0;
  for (let i = 0; i < o.length; i++) {
    const a = o[i]!;
    const b = o[(i + 1) % o.length]!;
    const k = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1])));
    for (let t = 0; t < k; t++) {
      n++;
      if (peak(range, a[0] + ((b[0] - a[0]) * t) / k, a[1] + ((b[1] - a[1]) * t) / k, w, h) < SURF.edge) soft++;
    }
  }
  return n ? soft / n : 0;
}
