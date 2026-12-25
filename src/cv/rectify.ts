/**
 * Box picture: straighten ("rectify") a photo of the box picture from its 4 corners, and an
 * automatic first guess of those corners (PLAN §5 wizard step 2, RESEARCH §9).
 * Runs in the reader worker and in Node tests. Every OpenCV object is freed through withScope.
 *
 * The picture's true shape (width : height) is worked out from the corner geometry with the
 * whiteboard method of Zhang & He (2004): a photographed rectangle's 4 corners, with the camera's
 * centre at the image centre, determine the camera's focal length and the rectangle's aspect.
 * When the photo is taken nearly straight on, the focal length can't be recovered; a typical
 * iPhone main-camera value is used instead (the aspect then barely depends on it).
 */
import { cvGuard, type Cv } from './loadCv';
import { withScope } from './scope';
import { copyRows, type PixelBuffer } from './frameAnalyser';
import { plainPhoto } from './plainPhoto';

export type Point = [number, number];

export interface RectifyOptions {
  /** Longest side of the result (px). */
  maxSide?: number;
  /** Size of the whole photo the corners refer to (for the camera centre), if `img` is a crop of it. */
  imageSize?: { width: number; height: number };
  /** Where `img` starts inside the whole photo (px), if it is a crop. */
  offset?: Point;
  /** Known focal length in photo px (else estimated). */
  focalPx?: number;
}

export interface RectifiedImage {
  /** RGBA pixels, width × height × 4, continuous. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
  /** Width : height of the picture, from the corner geometry. */
  aspect: number;
  /** How the aspect was found. */
  aspectMethod: AspectEstimate['method'];
}

/** The reader's answer to rectifyBox (src/shared/apis.ts). */
export interface RectifyBoxResult {
  jpeg: Blob;
  width: number;
  height: number;
  aspect: number;
  /** Full size of the photo (px, the right way up). */
  photoWidth: number;
  photoHeight: number;
  /** The corners in photo px (top-left, top-right, bottom-right, bottom-left). */
  cornersPx: Point[];
  ms: number;
}

export const RECTIFIED_MAX_SIDE = 2048;
/** iPhone main camera (26 mm equivalent): focal length ≈ 0.8 × the long side in px. */
export const DEFAULT_FOCAL_FACTOR = 0.8;

const sub = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
const dist = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const cross2 = (a: Point, b: Point): number => a[0] * b[1] - a[1] * b[0];

/** Corners as top-left, top-right, bottom-right, bottom-left (by position in the photo). */
export function orderCorners(points: Point[]): Point[] {
  if (points.length !== 4) throw new Error('Need exactly 4 corners');
  const cx = points.reduce((s, p) => s + p[0], 0) / 4;
  const cy = points.reduce((s, p) => s + p[1], 0) / 4;
  // Sort by angle around the centre (clockwise on screen, y down), then start at the top-left.
  const sorted = [...points].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let start = 0;
  for (let i = 1; i < 4; i++) if (sorted[i]![0] + sorted[i]![1] < sorted[start]![0] + sorted[start]![1]) start = i;
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]!);
}

/**
 * Checks that 4 corners (TL, TR, BR, BL) make a usable picture outline. Returns a problem in
 * words, or null. `minArea` is the smallest area allowed (same units squared).
 */
export function checkQuad(c: Point[], minArea = 0): string | null {
  if (c.length !== 4 || c.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) return 'The four corners are missing.';
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const z = cross2(sub(c[(i + 1) % 4]!, c[i]!), sub(c[(i + 2) % 4]!, c[(i + 1) % 4]!));
    if (Math.abs(z) < 1e-12) return 'Three corners are in a straight line. Drag each dot to a corner of the picture.';
    const s = Math.sign(z);
    if (sign && s !== sign) return 'The outline crosses over itself. Drag each dot to its own corner of the picture.';
    sign = s;
  }
  let area = 0;
  for (let i = 0; i < 4; i++) area += cross2(c[i]!, c[(i + 1) % 4]!);
  if (Math.abs(area) / 2 <= minArea) return 'The outline is too small. Drag the dots out to the corners of the picture.';
  return null;
}

export interface AspectEstimate {
  /** Width : height. */
  aspect: number;
  focalPx: number;
  method: 'perspective' | 'default-focal' | 'given-focal';
}

/**
 * Width : height of the real rectangle whose photo has corners `c` (TL, TR, BR, BL, photo px),
 * for a photo of `w × h` px (camera centre at its middle). Zhang & He, "Whiteboard scanning and
 * image enhancement" (2004), §2.
 */
export function estimateAspect(c: Point[], w: number, h: number, focalPx?: number): AspectEstimate {
  const u0 = w / 2;
  const v0 = h / 2;
  const hom = (p: Point): [number, number, number] => [p[0] - u0, p[1] - v0, 1];
  // Zhang & He number the corners m1 = TL, m2 = TR, m3 = BL, m4 = BR.
  const m1 = hom(c[0]!);
  const m2 = hom(c[1]!);
  const m4 = hom(c[2]!);
  const m3 = hom(c[3]!);
  const cross = (a: number[], b: number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
  const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
  const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]!);
  const n3 = m3.map((v, i) => k3 * v - m1[i]!);
  const ratio = (f: number) => Math.sqrt((n2[0]! ** 2 + n2[1]! ** 2 + f * f * n2[2]! ** 2) / (n3[0]! ** 2 + n3[1]! ** 2 + f * f * n3[2]! ** 2));
  const long = Math.max(w, h);
  if (focalPx && focalPx > 0) return { aspect: ratio(focalPx), focalPx, method: 'given-focal' };
  const f2 = -(n2[0]! * n3[0]! + n2[1]! * n3[1]!) / (n2[2]! * n3[2]!);
  // The focal length can only be measured when BOTH pairs of sides visibly converge (each side
  // pair's perspective term, relative to the photo size, above ~3 %); then a believable phone
  // value (0.5–2 × the long side) is accepted.
  const persp2 = (Math.abs(n2[2]!) * long) / Math.hypot(n2[0]!, n2[1]!);
  const persp3 = (Math.abs(n3[2]!) * long) / Math.hypot(n3[0]!, n3[1]!);
  if (persp2 > 0.03 && persp3 > 0.03 && Number.isFinite(f2) && f2 > 0) {
    const f = Math.sqrt(f2);
    if (f > 0.5 * long && f < 2 * long) {
      const a = ratio(f);
      if (Number.isFinite(a) && a > 0) return { aspect: a, focalPx: f, method: 'perspective' };
    }
  }
  const f = DEFAULT_FOCAL_FACTOR * long;
  const a = ratio(f);
  if (Number.isFinite(a) && a > 0) return { aspect: a, focalPx: f, method: 'default-focal' };
  // Last resort: mean side lengths.
  return { aspect: (dist(c[0]!, c[1]!) + dist(c[3]!, c[2]!)) / (dist(c[0]!, c[3]!) + dist(c[1]!, c[2]!)), focalPx: f, method: 'default-focal' };
}

/** Output size: the given aspect, about as many pixels as the photo has across the picture, at most `maxSide`. */
export function rectifiedSize(c: Point[], aspect: number, maxSide = RECTIFIED_MAX_SIDE): { width: number; height: number } {
  const seen = Math.max(dist(c[0]!, c[1]!), dist(c[3]!, c[2]!), dist(c[0]!, c[3]!), dist(c[1]!, c[2]!));
  const long = Math.max(16, Math.min(maxSide, Math.round(seen)));
  return aspect >= 1
    ? { width: long, height: Math.max(1, Math.round(long / aspect)) }
    : { width: Math.max(1, Math.round(long * aspect)), height: long };
}

/**
 * Straightens the picture inside `corners` (TL, TR, BR, BL; px of the whole photo). `img` is the
 * photo or a crop of it (see options.offset / imageSize). Returns continuous RGBA pixels.
 */
export function rectifyQuad(cv: Cv, img: PixelBuffer, order: 'RGBA' | 'BGRA', corners: Point[], opts: RectifyOptions = {}): RectifiedImage {
  const problem = checkQuad(corners, 16);
  if (problem) throw new Error(problem);
  const size = opts.imageSize ?? { width: img.width, height: img.height };
  const est = estimateAspect(corners, size.width, size.height, opts.focalPx);
  const out = rectifiedSize(corners, est.aspect, opts.maxSide ?? RECTIFIED_MAX_SIDE);
  const [ox, oy] = opts.offset ?? [0, 0];
  return cvGuard(cv, () =>
    withScope((s) => {
      const src = s.keep(new cv.Mat(img.height, img.width, cv.CV_8UC4));
      copyRows(src, img, 4);
      const from = s.keep(cv.matFromArray(4, 1, cv.CV_32FC2, corners.flatMap(([x, y]) => [x - ox, y - oy])));
      const W = out.width;
      const H = out.height;
      const to = s.keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W, 0, W, H, 0, H]));
      const M = s.keep(cv.getPerspectiveTransform(from, to));
      const warped = s.keep(new cv.Mat());
      cv.warpPerspective(src, warped, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar(255, 255, 255, 255));
      let rgba = warped;
      if (order === 'BGRA') {
        rgba = s.keep(new cv.Mat());
        cv.cvtColor(warped, rgba, cv.COLOR_BGRA2RGBA);
      }
      // Fully opaque, copied out of WebAssembly memory.
      const data = new Uint8ClampedArray(rgba.data as Uint8Array);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      return { data, width: W, height: H, aspect: est.aspect, aspectMethod: est.method };
    }),
  );
}

/** The starting outline when nothing better is known: 12 % in from each edge (normalised 0–1). */
export function defaultCorners(): Point[] {
  return [
    [0.12, 0.12],
    [0.88, 0.12],
    [0.88, 0.88],
    [0.12, 0.88],
  ];
}

/**
 * A first guess of the box picture's corners (normalised 0–1, TL, TR, BR, BL), or null if no clear
 * 4-sided outline covering at least 15 % of the photo is found. The owner always checks and drags.
 * Looks for the biggest 4-cornered outline among strong edges, on a copy at most 640 px across.
 */
export function findBoxQuad(cv: Cv, img: PixelBuffer, order: 'RGBA' | 'BGRA'): Point[] | null {
  return cvGuard(cv, () =>
    withScope((s) => {
      const src = s.keep(new cv.Mat(img.height, img.width, cv.CV_8UC4));
      copyRows(src, img, 4);
      const gray = s.keep(new cv.Mat());
      cv.cvtColor(src, gray, order === 'RGBA' ? cv.COLOR_RGBA2GRAY : cv.COLOR_BGRA2GRAY);
      const scale = Math.min(1, 640 / Math.max(img.width, img.height));
      let small = gray;
      if (scale < 1) {
        small = s.keep(new cv.Mat());
        cv.resize(gray, small, new cv.Size(Math.round(img.width * scale), Math.round(img.height * scale)), 0, 0, cv.INTER_AREA);
      }
      const W = small.cols as number;
      const H = small.rows as number;
      const blur = s.keep(new cv.Mat());
      cv.GaussianBlur(small, blur, new cv.Size(5, 5), 0);
      const edges = s.keep(new cv.Mat());
      cv.Canny(blur, edges, 40, 120);
      const kernel = s.keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
      cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, kernel);
      const contours = s.keep(new cv.MatVector());
      const hierarchy = s.keep(new cv.Mat());
      cv.findContours(edges, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      let best: Point[] | null = null;
      let bestArea = 0.15 * W * H;
      const n = contours.size() as number;
      for (let i = 0; i < n; i++) {
        const contour = s.keep(contours.get(i));
        const hull = s.keep(new cv.Mat());
        cv.convexHull(contour, hull, false, true);
        const area = cv.contourArea(hull) as number;
        if (area <= bestArea) continue;
        const peri = cv.arcLength(hull, true) as number;
        let quad: Point[] | null = null;
        for (const eps of [0.02, 0.03, 0.05, 0.08]) {
          const approx = s.keep(new cv.Mat());
          cv.approxPolyDP(hull, approx, eps * peri, true);
          if (approx.rows === 4) {
            const d = approx.data32S as Int32Array;
            quad = [0, 1, 2, 3].map((k) => [d[2 * k]!, d[2 * k + 1]!] as Point);
            break;
          }
        }
        if (!quad) {
          // Fall back to the tightest rotated rectangle around the outline.
          const rect = cv.minAreaRect(hull);
          const pts = cv.RotatedRect.points(rect) as Array<{ x: number; y: number }>;
          quad = pts.map((p) => [p.x, p.y] as Point);
        }
        const ordered = orderCorners(quad);
        if (checkQuad(ordered)) continue;
        best = ordered;
        bestArea = area;
      }
      if (!best) return null;
      return best.map(([x, y]) => [Math.min(1, Math.max(0, (x + 0.5) / W)), Math.min(1, Math.max(0, (y + 0.5) / H))] as Point);
    }),
  );
}

/** Longest side of the copy on which the box picture's sides are followed (px); all the lengths below are px of this copy. */
const FOLLOW_SIDE = 640;
/** Smallest colour difference (of 255, over red, green and blue together) that counts as a step. A pale sky beside a white box has 18 to 30. */
const COLOUR_STEP = 6;
/** What lies outside the picture's edge may differ this much from the box beside the two other edges (light, a shadow), and still be the box. */
const SAME_BOX = 16;
/** Share of a side on which the step must be seen: to follow the side at all, and to take a line as the picture's missing edge. */
const FOLLOW_SHARE = 0.6;
const EDGE_SHARE = 0.8;
/** Places looked at along a side. */
const SIDE_SAMPLES = 32;
/** Most places at which one side may end, its corner included (a photo of something else than a box could have very many). */
const MAX_ENDS = 4;

type Colour = [number, number, number];
type Line = [Point, Point];
/** A place on a side's line beyond its corner, and the box's colour beside it. */
interface SideEnd {
  /** Px beyond the corner. */
  u: number;
  box: Colour;
}

const colourDist = (a: Colour, b: Colour): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const go = (p: Point, way: Point, u: number): Point => [p[0] + way[0] * u, p[1] + way[1] * u];
const direction = (a: Point, b: Point): Point => {
  const d = dist(a, b) || 1;
  return [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
};
/** The way out of the picture across the side a → b (corners run clockwise on the photo). */
const outOf = (way: Point): Point => [way[1], -way[0]];

/** Where two lines cross (null: they run the same way). */
function crossing([a, b]: Line, [c, d]: Line): Point | null {
  const r = sub(b, a);
  const s = sub(d, c);
  const z = cross2(r, s);
  return Math.abs(z) < 1e-9 ? null : go(a, r, cross2(sub(c, a), s) / z);
}

/** The colour `k` px outside (below 0: inside) the side at `p` that runs along `way`, over 5 px along it. Null outside the photo. */
function colourBeside(img: PixelBuffer, p: Point, way: Point, k: number): Colour | null {
  const [x, y] = go(p, outOf(way), k);
  const sum: Colour = [0, 0, 0];
  for (let j = -2; j <= 2; j++) {
    const px = Math.round(x + way[0] * j);
    const py = Math.round(y + way[1] * j);
    if (px < 0 || py < 0 || px >= img.width || py >= img.height) return null;
    const i = py * img.stride + px * 4;
    for (let c = 0; c < 3; c++) sum[c]! += img.data[i + c]! / 5;
  }
  return sum;
}

/**
 * The step in colour across a side at `p`, and the colour outside. A thin line printed on the box must not count: the outside is the middle
 * colour of five depths, and the picture has to differ from it at each of three depths.
 */
function stepAcross(img: PixelBuffer, p: Point, way: Point): { step: number; outside: Colour } | null {
  const out = [2, 3, 4, 5, 6].map((k) => colourBeside(img, p, way, k));
  const inside = [-2, -3, -4].map((k) => colourBeside(img, p, way, k));
  if (out.includes(null) || inside.includes(null)) return null;
  const outside = [0, 1, 2].map((c) => out.map((o) => o![c]!).sort((a, b) => a - b)[2]!) as Colour;
  return { step: Math.min(...inside.map((i) => colourDist(i!, outside))), outside };
}

/** Share of the side a → b (corners in clockwise order) that has a step with the box outside it. `box`: the box's colour at a and at b, if known. */
function shareWithStep(img: PixelBuffer, [a, b]: Line, box?: [Colour, Colour]): number {
  const way = direction(a, b);
  let n = 0;
  for (let i = 1; i < SIDE_SAMPLES; i++) {
    const t = i / SIDE_SAMPLES;
    const s = stepAcross(img, go(a, sub(b, a), t), way);
    if (!s || s.step < COLOUR_STEP) continue;
    if (box && colourDist(s.outside, box[0].map((v, c) => v + (box[1][c]! - v) * t) as Colour) > SAME_BOX) continue;
    n++;
  }
  return n / (SIDE_SAMPLES - 1);
}

/**
 * Moves the two ends of a side, `a` along `wayA` and `b` along `wayB`, at most about `reach` px, to where the colour changes most sharply all
 * along it. One strong spot counts little more than a weak step, so a long pale edge wins over a short dark one. The colours must differ close
 * to the side and a little further away from it, which they don't beside a thin printed line (`thin`: such a line will do, too).
 */
function settleSide(img: PixelBuffer, [a, b]: Line, wayA: Point, wayB: Point, reach: number, thin = false): Line {
  const sharpness = (p: Point, q: Point): number => {
    const way = direction(p, q);
    let sum = 0;
    for (let i = 1; i < SIDE_SAMPLES; i++) {
      const at = go(p, sub(q, p), i / SIDE_SAMPLES);
      const [o1, i1, o3, i3] = [1, -1, 3, -3].map((k) => colourBeside(img, at, way, k));
      if (o1 && i1 && o3 && i3) sum += Math.min(20, colourDist(o1, i1), thin ? 20 : colourDist(o3, i3));
    }
    return sum;
  };
  let u = 0;
  let v = 0;
  for (const grid of [2, 1, 0.5]) {
    const r = grid === 2 ? Math.ceil(reach / 2) : 1;
    let best = -Infinity;
    const [u0, v0] = [u, v];
    for (let i = -r; i <= r; i++) {
      for (let j = -r; j <= r; j++) {
        // (Of places that look the same, the nearest.)
        const s = sharpness(go(a, wayA, u0 + i * grid), go(b, wayB, v0 + j * grid)) - 0.01 * (Math.abs(i) + Math.abs(j));
        if (s <= best) continue;
        best = s;
        u = u0 + i * grid;
        v = v0 + j * grid;
      }
    }
  }
  return [go(a, wayA, u), go(b, wayB, v)];
}

/**
 * Follows a side beyond its corner, along `way` (`clockwise`: that is also the order of the corners), and gives the places where its step in
 * colour ends: the corner itself first, then every end found further out. A short stretch without a step (a white cloud beside a white box) is
 * passed over, but not a longer one: the letters on a box often begin right above the picture's corner.
 */
function sideEnds(img: PixelBuffer, corner: Point, way: Point, clockwise: boolean, length: number): SideEnd[] {
  const along: Point = clockwise ? way : [-way[0], -way[1]];
  const maxGap = Math.max(3, 0.08 * length);
  const start = stepAcross(img, go(corner, way, -4), along);
  if (!start) return [];
  let last: SideEnd = { u: 0, box: start.outside };
  const ends = [last];
  for (let u = 1; u <= 2 * length && ends.length < MAX_ENDS; u++) {
    const s = stepAcross(img, go(corner, way, u), along);
    if (s && s.step >= COLOUR_STEP) {
      last = { u, box: s.outside };
      continue;
    }
    if (last.u === u - 1 && last.u > 0) ends.push(last);
    if (!s || u - last.u > maxGap) break;
  }
  return ends;
}

/** Whether the side lies on a thin line printed on the box: something else on the line itself, and the same plain colour on both sides of it. */
function onPrintedLine(img: PixelBuffer, [a, b]: Line): boolean {
  const way = direction(a, b);
  let n = 0;
  for (let i = 1; i < SIDE_SAMPLES; i++) {
    const at = go(a, sub(b, a), i / SIDE_SAMPLES);
    const [o, l, c, r, p] = [4, 1, 0, -1, -4].map((k) => colourBeside(img, at, way, k));
    if (!o || !l || !c || !r || !p || colourDist(o, p) >= COLOUR_STEP) continue;
    if (Math.max(colourDist(l, o), colourDist(c, o), colourDist(r, o)) >= COLOUR_STEP) n++;
  }
  return n / (SIDE_SAMPLES - 1) >= FOLLOW_SHARE;
}

/**
 * The outline with every side that lies on a line printed round the picture moved in to the picture's own edge: the first line further in that
 * has a step along nearly all of it, at most 15 % of the way across. Null if no side had to be moved.
 */
function offPrintedLines(img: PixelBuffer, quad: Point[]): Point[] | null {
  let found = false;
  const lines = quad.map((a, i): Line => {
    const b = quad[(i + 1) % 4]!;
    const out = outOf(direction(a, b));
    const on = settleSide(img, [a, b], out, out, 6, true);
    if (!onPrintedLine(img, on)) return [a, b];
    const farA = quad[(i + 3) % 4]!;
    const farB = quad[(i + 2) % 4]!;
    const wayA = direction(on[0], farA);
    const wayB = direction(on[1], farB);
    const across = Math.min(dist(on[0], farA), dist(on[1], farB));
    for (let d = 4; d < 0.15 * across; d++) {
      const line: Line = [go(on[0], wayA, d), go(on[1], wayB, d)];
      if (shareWithStep(img, line) < FOLLOW_SHARE) continue;
      const edge = settleSide(img, line, wayA, wayB, 4);
      if (shareWithStep(img, edge) < EDGE_SHARE) continue;
      found = true;
      return edge;
    }
    return [a, b];
  });
  const corners = lines.map((l, i) => crossing(lines[(i + 3) % 4]!, l));
  return found && corners.every((p) => p !== null) && !checkQuad(corners) ? corners : null;
}

/**
 * The outline `quad` (px of `img`) with those sides moved outward that lie inside the picture. Where a picture is as pale as its box (a sky that
 * fades to white), or as dark, its edge is too weak for findBoxQuad, which then draws the side through the middle of the picture. But the two
 * neighbouring sides go on beyond it: there is still a step in colour across them, and it ends exactly where the picture ends. So both are
 * followed outward, and where they end, a straight step must join them, with the picture on one side of it and on the other the box, in the
 * colour that it has beside the two neighbours. A thin line printed round the picture has the box on both sides, and outside the box's own edge
 * lies the table: neither is taken. The first line that fits counts, so a side that is right already stays, and when none has to be moved,
 * `quad` itself is given back. (If the outline is that printed line, it is first moved in to the picture.)
 */
export function growToPicture(img: PixelBuffer, quad: Point[]): Point[] {
  const inner = offPrintedLines(img, quad);
  // The sides as straight lines, set exactly on the colour step near them; one without a step along most of it stays as it is and isn't followed.
  const lines: Line[] = (inner ?? quad).map((a, i, c) => [a, c[(i + 1) % 4]!]);
  const clear = lines.map((l, i) => {
    const out = outOf(direction(l[0], l[1]));
    const on = settleSide(img, l, out, out, 6);
    if (shareWithStep(img, on) < FOLLOW_SHARE) return false;
    lines[i] = on;
    return true;
  });
  const moved = [false, false, false, false];
  // Twice round, because a side that has been moved makes its neighbours longer and can be followed itself.
  for (let i = 0; i < 8; i++) {
    if (i === 4 && !moved.includes(true)) break;
    const s = i % 4;
    const before = (s + 3) % 4;
    const after = (s + 1) % 4;
    if (moved[s] || !clear[before] || !clear[after]) continue;
    // The side's two corners on its neighbours' lines, and the way on from there.
    const [farA, a] = lines[before]!;
    const [b, farB] = lines[after]!;
    const wayA = direction(farA, a);
    const wayB = direction(farB, b);
    const lengthA = dist(farA, a);
    const lengthB = dist(farB, b);
    const endsB = sideEnds(img, b, wayB, false, lengthB);
    const pairs = sideEnds(img, a, wayA, true, lengthA).flatMap((x) => endsB.map((y) => [x, y] as const));
    pairs.sort((p, q) => p[0].u + p[1].u - q[0].u - q[1].u);
    for (const [x, y] of pairs) {
      const line = settleSide(img, [go(a, wayA, x.u), go(b, wayB, y.u)], wayA, wayB, 6);
      if (shareWithStep(img, line, [x.box, y.box]) < EDGE_SHARE) continue;
      // (findBoxQuad's own outline is up to 3 px beside the picture's edge.)
      const beyond = Math.max(dist(farA, line[0]) - lengthA, dist(farB, line[1]) - lengthB);
      if (beyond > Math.max(4, 0.02 * Math.max(lengthA, lengthB))) {
        lines[s] = line;
        lines[before] = [farA, line[0]];
        lines[after] = [line[1], farB];
        clear[s] = moved[s] = true;
      }
      break;
    }
  }
  if (!inner && !moved.includes(true)) return quad;
  // Each side once more over its full length; the corners are where they cross.
  const full = lines.map((l, i) => {
    const out = outOf(direction(l[0], l[1]));
    return clear[i] ? settleSide(img, l, out, out, 2) : l;
  });
  const corners = full.map((l, i) => crossing(full[(i + 3) % 4]!, l));
  const inPhoto = (p: Point | null): p is Point => !!p && p[0] >= -1 && p[1] >= -1 && p[0] <= img.width && p[1] <= img.height;
  return corners.every(inPhoto) && !checkQuad(corners) ? corners : quad;
}

/**
 * A first guess of the box picture's corners, like findBoxQuad, which looks only for strong edges; then the sides that it drew through the
 * middle of the picture, because the picture fades into its box there, are moved out to the picture's edge (growToPicture).
 */
export function findBoxPicture(cv: Cv, img: PixelBuffer, order: 'RGBA' | 'BGRA'): Point[] | null {
  const quad = findBoxQuad(cv, img, order);
  if (!quad) return null;
  return cvGuard(cv, () =>
    withScope((s) => {
      const src = s.keep(new cv.Mat(img.height, img.width, cv.CV_8UC4));
      copyRows(src, img, 4);
      const scale = Math.min(1, FOLLOW_SIDE / Math.max(img.width, img.height));
      let small = src;
      if (scale < 1) {
        small = s.keep(new cv.Mat());
        cv.resize(src, small, new cv.Size(Math.round(img.width * scale), Math.round(img.height * scale)), 0, 0, cv.INTER_AREA);
      }
      const W = small.cols as number;
      const H = small.rows as number;
      // (RGBA or BGRA makes no difference: only distances between colours are used.)
      const found = quad.map(([x, y]) => [x * W - 0.5, y * H - 0.5] as Point);
      const grown = growToPicture({ data: small.data as Uint8Array, width: W, height: H, stride: W * 4 }, found);
      if (grown === found) return quad;
      return grown.map(([x, y]) => [Math.min(1, Math.max(0, (x + 0.5) / W)), Math.min(1, Math.max(0, (y + 0.5) / H))] as Point);
    }),
  );
}

/** Decodes a photo (the right way up, without its gain map) so its long side is at most `maxSide` px. Worker or page; not Node. */
export async function decodeAtMost(photo: Blob, size: { width: number; height: number } | null, maxSide: number): Promise<ImageBitmap> {
  const blob = await plainPhoto(photo);
  if (!size) {
    const probe = await createImageBitmap(blob);
    if (Math.max(probe.width, probe.height) <= maxSide) return probe;
    size = { width: probe.width, height: probe.height };
    probe.close();
  }
  const s = Math.min(1, maxSide / Math.max(size.width, size.height));
  if (s >= 1) return createImageBitmap(blob);
  return createImageBitmap(blob, { resizeWidth: Math.max(1, Math.round(size.width * s)), resizeHeight: Math.max(1, Math.round(size.height * s)), resizeQuality: 'high' });
}
