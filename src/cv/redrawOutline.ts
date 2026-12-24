/**
 * A doubtful outline drawn anew (M10 part 8), so that a piece with a "?" gets its true shape.
 *
 * Most outlines with a "?" miss a part of their piece: a knob, a corner or a strip with another print than the rest, or print close to
 * the table's colour. Some take in a scratch or a patch of shine. In the photo the cut edge is plain to see, and about 100 other pieces of
 * the same photo are outlined right already. So the photo itself says what "inside a piece" and "just beside one" look like, on any
 * table and in any light:
 *  1. The colours of all pixels inside the right outlines, and of those beside them (table, cut side, shadow), each against the table's
 *     colour near it (learnColours).
 *  2. Round the doubtful outline, the border between piece and table that fits these colours best and runs along edges: the cheapest cut
 *     through a grid (minCut). The middle of the old outline is the piece for sure, other pieces and the photo's edge aren't.
 *  3. A knob with a print of its own can still be left out, as its colours may be the table's. If something that the table can't flow into
 *     (surfaces.ts tableFlow) sticks out, it is taken in with its colours, and the border is drawn once more. A strip of shadow beside the
 *     piece doesn't stick out that far.
 *
 * The result is only a shape on the small image; pieceFinder.ts traces its edge in the full photo and decides whether it is better.
 */
import type { Vec2 } from '../project/types';
import { distanceIn } from './outlineCheck';
import { fillPolygons } from './tableModel';

/** Lengths in piece sides. */
export const REDRAW = {
  /** At least so many right outlines to learn from. */
  learn: 12,
  /** No more of the image than this is drawn anew per photo (px; an outline takes about 14,000 on a photo of 120 pieces): speed. */
  work: 6e5,
  /** "Beside a piece" is up to this far from it. */
  near: 0.35,
  /** Looked at this far round the old outline. */
  round: 0.6,
  /** Deeper than this inside the old outline is the piece for sure. */
  core: 0.16,
  /** How much one pixel's colour can say (natural logarithm of the odds). */
  most: 3,
  /** …and how much it says that a pixel lies in the old outline. */
  own: 1.8,
  /** A border costs `border` + `line` per pixel, less of the latter where the colours differ by about `edge` levels or more. */
  border: 0.25,
  line: 3,
  edge: 6,
  /** Whiskers narrower than twice this are cut off. */
  whisker: 0.045,
  /** Something the table can't flow into says this much more per pixel, when it sticks out at least `out`. */
  shut: 2,
  out: 0.16,
  /** …and it says this much for the piece then, besides its colours. */
  rest: 0.8,
};

export interface DrawMaps {
  width: number;
  height: number;
  /** Interleaved RGB. */
  rgb: Uint8Array;
  /** 1: looked at. */
  allowed: Uint8Array;
  /** 1: the table flows there. */
  flow: Uint8Array;
  /** The number + 1 of the outline each pixel lies in (0 = none). */
  own: Int32Array;
  /** The table's colour at a pixel, from the table round it. */
  tableAt: (x: number, y: number, out: number[]) => void;
}

/** A shape in a box of the maps: 255 inside. */
export interface Shape {
  x0: number;
  y0: number;
  w: number;
  h: number;
  roi: Uint8Array;
  area: number;
}

/** How often each colour is found inside the pieces and beside them (shares), and what that says for a piece (log odds). */
export interface Colours {
  inside: Float32Array;
  beside: Float32Array;
  says: Float32Array;
}

/** A colour against the table's: brightness (logarithm), red against green, blue against green. */
const BINS = [20, 20, 24] as const;
const FROM = [Math.log(0.2), -0.25, -0.2] as const;
const TO = [Math.log(1.5), 0.25, 0.4] as const;
const ALL = BINS[0] * BINS[1] * BINS[2];
/** A share that no colour falls below, as if it had been seen this often. */
const RARE = 2e-5;

const at = [0, 0, 0];
const part = (v: number, i: 0 | 1 | 2) => Math.max(0, Math.min(BINS[i] - 1, Math.floor(((v - FROM[i]) / (TO[i] - FROM[i])) * BINS[i])));
function binOf(m: DrawMaps, x: number, y: number): number {
  m.tableAt(x, y, at);
  const p = 3 * (y * m.width + x);
  const r = m.rgb[p]! / at[0]!;
  const g = m.rgb[p + 1]! / at[1]!;
  const b = m.rgb[p + 2]! / at[2]!;
  const a = Math.max(0.02, (r + 2 * g + b) / 4);
  return (part(Math.log(a), 0) * BINS[1] + part((r - g) / a, 1)) * BINS[2] + part((b - g) / a, 2);
}

/** Smoothed over the neighbouring colours, as shares. */
function shares(count: Float32Array): Float32Array {
  let from = count;
  for (const [step, len] of [
    [1, BINS[2]],
    [BINS[2], BINS[1]],
    [BINS[2] * BINS[1], BINS[0]],
  ] as const) {
    const to = new Float32Array(ALL);
    for (let i = 0; i < ALL; i++) {
      const k = Math.floor(i / step) % len;
      to[i] = 0.5 * from[i]! + 0.25 * from[k > 0 ? i - step : i]! + 0.25 * from[k < len - 1 ? i + step : i]!;
    }
    from = to;
  }
  let sum = 0;
  for (const v of from) sum += v;
  return from.map((v) => v / (sum || 1));
}

const odds = (inside: number, beside: number) => Math.max(-REDRAW.most, Math.min(REDRAW.most, Math.log((inside + RARE) / (beside + RARE))));

interface Box {
  x0: number;
  y0: number;
  w: number;
  h: number;
}

/** The box round an outline, `pad` px wider, inside the maps. */
function boxRound(m: DrawMaps, o: Vec2[], pad: number): Box {
  let [xa, ya, xb, yb] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of o) {
    xa = Math.min(xa, x);
    xb = Math.max(xb, x);
    ya = Math.min(ya, y);
    yb = Math.max(yb, y);
  }
  const x0 = Math.max(0, Math.floor(xa) - pad);
  const y0 = Math.max(0, Math.floor(ya) - pad);
  return { x0, y0, w: Math.min(m.width, Math.ceil(xb) + pad + 1) - x0, h: Math.min(m.height, Math.ceil(yb) + pad + 1) - y0 };
}

/** Step 1, from the outlines with these numbers (their index in `own` - 1). */
export function learnColours(m: DrawMaps, outlines: Vec2[][], right: number[], side: number): Colours {
  const inside = new Float32Array(ALL);
  const beside = new Float32Array(ALL);
  const near = Math.round(REDRAW.near * side);
  const seen = new Uint8Array(m.width * m.height);
  for (const i of right) {
    const { x0, y0, w, h } = boxRound(m, outlines[i]!, near);
    if (w < 3 || h < 3) continue;
    const off = new Uint8Array(w * h);
    for (let q = 0; q < off.length; q++) off[q] = m.own[(y0 + Math.floor(q / w)) * m.width + x0 + (q % w)] === i + 1 ? 0 : 1;
    const far = distanceIn(off, w, h);
    // Every second row and column says enough (speed).
    for (let y = y0 & 1; y < h; y += 2)
      for (let x = x0 & 1; x < w; x += 2) {
        const p = (y0 + y) * m.width + x0 + x;
        const mine = m.own[p] === i + 1;
        if (seen[p] || !m.allowed[p] || (!mine && (m.own[p] || far[y * w + x]! > 3 * near))) continue;
        seen[p] = 1;
        (mine ? inside : beside)[binOf(m, x0 + x, y0 + y)]!++;
      }
  }
  const [a, b] = [shares(inside), shares(beside)];
  return { inside: a, beside: b, says: a.map((v, i) => odds(v, b[i]!)) };
}

/** What a piece is on the maps, drawn anew: steps 2 (`first`) and 3 (`more`, when something sticks out of the first). */
export function redrawOutline(m: DrawMaps, colours: Colours, o: Vec2[], id: number, side: number): { first: Shape; more: Shape | null } | null {
  const box = boxRound(m, o, Math.ceil(REDRAW.round * side));
  const { x0, y0, w, h } = box;
  const n = w * h;
  if (w < 5 || h < 5) return null;
  const mine = new Uint8Array(n);
  fillPolygons(mine, w, h, [o.map(([x, y]): Vec2 => [x - x0, y - y0])]);
  const deep = distanceIn(mine, w, h);
  const bins = new Int32Array(n);
  // Not the piece for sure: other pieces, what isn't looked at, the rim of the box.
  const never = new Uint8Array(n);
  const flows = new Uint8Array(n);
  const right = new Float32Array(n);
  const down = new Float32Array(n);
  const cost = (p: number, r: number) => {
    const d = Math.max(Math.abs(m.rgb[p]! - m.rgb[r]!), Math.abs(m.rgb[p + 1]! - m.rgb[r + 1]!), Math.abs(m.rgb[p + 2]! - m.rgb[r + 2]!)) / REDRAW.edge;
    return REDRAW.border + REDRAW.line * Math.exp(-(d * d) / 2);
  };
  for (let y = 0, q = 0; y < h; y++)
    for (let x = 0; x < w; x++, q++) {
      const p = (y0 + y) * m.width + x0 + x;
      bins[q] = binOf(m, x0 + x, y0 + y);
      never[q] = !m.allowed[p] || (m.own[p] && m.own[p] !== id) || x === 0 || y === 0 || x === w - 1 || y === h - 1 ? 1 : 0;
      flows[q] = m.flow[p]!;
      if (x < w - 1) right[q] = cost(3 * p, 3 * (p + 1));
      if (y < h - 1) down[q] = cost(3 * p, 3 * (p + m.width));
    }
  const SURE = 1e6;
  const core = 3 * REDRAW.core * side;
  const draw = (says: (q: number) => number): Uint8Array => {
    const u = new Float32Array(n);
    for (let q = 0; q < n; q++) {
      if (never[q]) u[q] = -SURE;
      else if (deep[q]! >= core) u[q] = SURE;
      else u[q] = says(q) + (mine[q] ? REDRAW.own : 0);
    }
    return minCut(w, h, u, right, down);
  };
  const plain = (q: number) => colours.says[bins[q]!]!;
  const drawn = draw(plain);
  // The part with the deepest point of the old outline.
  let middle = -1;
  for (let q = 0, best = 0; q < n; q++)
    if (drawn[q] && deep[q]! > best) {
      best = deep[q]!;
      middle = q;
    }
  if (middle < 0) return null;
  const tidy = (a: Uint8Array): Uint8Array => {
    const kept = new Uint8Array(n);
    for (const q of takeOut(opened(a, w, h, REDRAW.whisker * side), w, h, middle)) kept[q] = 1;
    return kept;
  };
  const first = tidy(drawn);
  const shape = (a: Uint8Array): Shape => ({ ...box, roi: a.map((v) => (v ? 255 : 0)), area: a.reduce((s, v) => s + v, 0) });

  // Step 3. What the table can't flow into beside it.
  const shut = first.map((v, q) => (v || never[q] || flows[q] ? 0 : 1));
  const far = distanceIn(
    first.map((v) => 1 - v),
    w,
    h,
  );
  const out = 3 * REDRAW.out * side;
  if (!shut.some((v, q) => v && far[q]! >= out)) return { first: shape(first), more: null };
  const wide = draw((q) => plain(q) + REDRAW.shut * shut[q]!);
  const add = wide.map((v, q) => (v && shut[q] ? 1 : 0));
  const extra = new Uint8Array(n);
  const count = new Float32Array(ALL);
  let any = false;
  for (let s = 0; s < n; s++) {
    const part = takeOut(add, w, h, s);
    if (!part.some((q) => far[q]! >= out)) continue;
    any = true;
    for (const q of part) {
      extra[q] = 1;
      count[bins[q]!]!++;
    }
  }
  if (!any) return { first: shape(first), more: null };
  // Its own colours count for the piece, too.
  const its = shares(count);
  const more = draw((q) => odds((colours.inside[bins[q]!]! + its[bins[q]!]!) / 2, colours.beside[bins[q]!]!) + REDRAW.rest * extra[q]!);
  return { first: shape(first), more: shape(tidy(more)) };
}

/** Without what is narrower than twice r (px). */
function opened(a: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const R = 3 * Math.max(1, r);
  const deep = distanceIn(a, w, h);
  const back = distanceIn(deep.map((v) => (v >= R ? 0 : 1)) as unknown as Uint8Array, w, h);
  return a.map((v, q) => (v && back[q]! < R ? 1 : 0));
}

/** Takes the marked pixels connected with pixel s out of `a`. */
function takeOut(a: Uint8Array, w: number, h: number, s: number): number[] {
  const list: number[] = [];
  const go = (q: number) => {
    if (!a[q]) return;
    a[q] = 0;
    list.push(q);
  };
  go(s);
  for (let i = 0; i < list.length; i++) {
    const q = list[i]!;
    const x = q % w;
    if (x > 0) go(q - 1);
    if (x < w - 1) go(q + 1);
    if (q >= w) go(q - w);
    if (q + w < w * h) go(q + w);
  }
  return list;
}

/**
 * The cheapest border on a grid of w × h pixels: 1 = piece. A pixel with u > 0 costs u outside the piece, one with u < 0 costs -u inside;
 * a border between a pixel and the next one to the right costs `right` there, and to the one below `down`. (The largest flow from the
 * pixels with u > 0 to the others, after Dinic: shortest ways first, until none is left. What the source still reaches is the piece.)
 */
export function minCut(w: number, h: number, u: Float32Array, right: Float32Array, down: Float32Array): Uint8Array {
  const n = w * h;
  const TINY = 1e-6;
  // What still fits through, from each pixel to its neighbours: right, left, down, up.
  const step = [1, -1, w, -w] as const;
  const room = [new Float64Array(n), new Float64Array(n), new Float64Array(n), new Float64Array(n)] as const;
  const source = new Float64Array(n);
  const sink = new Float64Array(n);
  for (let q = 0; q < n; q++) {
    if (q % w < w - 1) room[0][q] = room[1][q + 1] = right[q]!;
    if (q + w < n) room[2][q] = room[3][q + w] = down[q]!;
    if (u[q]! > 0) source[q] = u[q]!;
    else sink[q] = -u[q]!;
  }
  // First straight into the neighbours: most of it goes there, and few ways are left to look for.
  for (let k = 0; k < 4; k++)
    for (let q = 0; q < n; q++) {
      if (source[q]! <= TINY || room[k]![q]! <= TINY) continue;
      const t = q + step[k]!;
      const f = Math.min(source[q]!, room[k]![q]!, sink[t]!);
      if (f <= 0) continue;
      source[q]! -= f;
      sink[t]! -= f;
      room[k]![q]! -= f;
      room[k ^ 1]![t]! += f;
    }
  const level = new Int32Array(n);
  const turn = new Uint8Array(n);
  const list = new Int32Array(n);
  const way = new Int32Array(n + 1);
  const by = new Uint8Array(n + 1);
  for (;;) {
    level.fill(-1);
    let end = 0;
    let ends = false;
    for (let q = 0; q < n; q++)
      if (source[q]! > TINY) {
        level[q] = 0;
        list[end++] = q;
      }
    for (let i = 0; i < end; i++) {
      const q = list[i]!;
      if (sink[q]! > TINY) ends = true;
      for (let k = 0; k < 4; k++) {
        const t = q + step[k]!;
        if (room[k]![q]! > TINY && level[t]! < 0) {
          level[t] = level[q]! + 1;
          list[end++] = t;
        }
      }
    }
    if (!ends) return Uint8Array.from(level, (l) => (l >= 0 ? 1 : 0));
    turn.fill(0);
    for (let s = 0; s < n; s++) {
      if (level[s] !== 0) continue;
      while (source[s]! > TINY) {
        // One way down the levels to a pixel with something left for the sink.
        let len = 0;
        way[0] = s;
        for (;;) {
          const q = way[len]!;
          if (sink[q]! > TINY) break;
          while (turn[q]! < 4 && !(room[turn[q]!]![q]! > TINY && level[q + step[turn[q]!]!] === level[q]! + 1)) turn[q]!++;
          if (turn[q]! < 4) {
            by[len] = turn[q]!;
            way[++len] = q + step[turn[q]!]!;
          } else if (len === 0) break;
          else turn[way[--len]!]!++;
        }
        const last = way[len]!;
        if (sink[last]! <= TINY) break;
        let f = Math.min(source[s]!, sink[last]!);
        for (let i = 0; i < len; i++) f = Math.min(f, room[by[i]!]![way[i]!]!);
        source[s]! -= f;
        sink[last]! -= f;
        for (let i = 0; i < len; i++) {
          room[by[i]!]![way[i]!]! -= f;
          room[by[i]! ^ 1]![way[i + 1]!]! += f;
        }
      }
    }
  }
}
