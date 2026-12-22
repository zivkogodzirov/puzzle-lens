/** Paints pieces out of a photo of the owner's table: what is left is a photo of the other pieces only (M10 part 4). */
import type { Cv } from './cv';
import type { decodeRgba } from './realFixtures';

type Photo = Awaited<ReturnType<typeof decodeRgba>>;

/**
 * The photo with everything inside the outlines, and `grow` px around them (their cut side and shadow), replaced by table: the
 * light on the table there from the free table around it, with the grain of a free spot nearby.
 */
export function paintOut(cv: Cv, img: Photo, outlines: number[][], grow = 14): Photo {
  const { width: W, height: H } = img;
  const mask = cv.Mat.zeros(H, W, cv.CV_8U);
  for (const o of outlines) {
    const points = cv.matFromArray(o.length / 2, 1, cv.CV_32SC2, o.map(Math.round));
    const list = new cv.MatVector();
    list.push_back(points);
    cv.fillPoly(mask, list, new cv.Scalar(255));
    list.delete();
    points.delete();
  }
  const disc = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * grow + 1, 2 * grow + 1));
  cv.dilate(mask, mask, disc);
  const out: Uint8Array = mask.data.slice();

  // The light: means of the free table in 8 × 8 px cells, from ever wider surroundings where a cell has too little of it.
  const f = 8;
  const w = Math.round(W / f);
  const h = Math.round(H / f);
  const sum = new Float32Array(w * h * 3);
  const share = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let dy = 0; dy < f; dy += 2)
        for (let dx = 0; dx < f; dx += 2) {
          const p = Math.min(H - 1, y * f + dy) * W + Math.min(W - 1, x * f + dx);
          if (out[p]) continue;
          share[y * w + x]! += 1 / 16;
          for (let c = 0; c < 3; c++) sum[(y * w + x) * 3 + c]! += img.data[p * 4 + c]! / 16;
        }
  const light = new Float32Array(w * h * 3);
  const known = new Uint8Array(w * h);
  for (const r of [4, 8, 16, 32, 64]) {
    const size = new cv.Size(2 * r + 1, 2 * r + 1);
    const a = cv.matFromArray(h, w, cv.CV_32FC3, Array.from(sum));
    const b = cv.matFromArray(h, w, cv.CV_32F, Array.from(share));
    cv.blur(a, a, size);
    cv.blur(b, b, size);
    for (let p = 0; p < w * h; p++) {
      if (known[p] || b.data32F[p] <= 0.25) continue;
      known[p] = 1;
      for (let c = 0; c < 3; c++) light[p * 3 + c] = a.data32F[p * 3 + c] / b.data32F[p];
    }
    a.delete();
    b.delete();
  }
  const small = cv.matFromArray(h, w, cv.CV_32FC3, Array.from(light));
  cv.blur(small, small, new cv.Size(7, 7));
  const full = new cv.Mat();
  cv.resize(small, full, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);

  // The grain: a free spot's difference from its own blur.
  const src = new cv.Mat(H, W, cv.CV_8UC4);
  src.data.set(img.data);
  const blur = new cv.Mat();
  cv.GaussianBlur(src, blur, new cv.Size(0, 0), 6);
  const free = (x: number, y: number) => x >= 12 && x < W - 12 && y >= 0 && y < H && !out[y * W + x] && !out[y * W + x + 10] && !out[y * W + x - 10];
  const data = new Uint8Array(img.data);
  const L: Float32Array = full.data32F;
  const B: Uint8Array = blur.data;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!out[p]) continue;
      let q = -1;
      for (const d of [97, -97, 193, -193, 291, -291, 389, -389, 487, -487, 601, -601]) {
        const yy = y + ((Math.abs(d) * 7) % 41) - 20;
        if (!free(x + d, yy)) continue;
        q = yy * W + x + d;
        break;
      }
      for (let c = 0; c < 3; c++) {
        const grain = q < 0 ? 0 : img.data[q * 4 + c]! - B[q * 4 + c]!;
        data[p * 4 + c] = Math.max(0, Math.min(255, Math.round(L[p * 3 + c]! + (Math.abs(grain) < 14 ? grain : 0))));
      }
    }
  for (const m of [mask, disc, small, full, src, blur]) m.delete();
  return { ...img, data };
}
