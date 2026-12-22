/**
 * The faster versions of three small helpers in src/cv/tableModel.ts (M10 part 4), each checked against a slow, plain one:
 * filling outlines, the table's colour along a row, and the shrunk picture.
 */
import { describe, expect, it } from 'vitest';
import { fieldAt, fieldRow, fillPolygons, inPoly, polygonBox, shrinkRgb, type LightField } from '../../src/cv/tableModel';
import type { Vec2 } from '../../src/project/types';

/** Repeatable random numbers 0…1. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return ((s ^ (s >>> 13)) >>> 0) / 4294967296;
  };
}

describe('fillPolygons and polygonBox', () => {
  const W = 90;
  const H = 70;
  /** The same by asking for every pixel (even–odd). */
  const slow = (polys: Vec2[][]) => {
    const m = new Uint8Array(W * H);
    for (const o of polys) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inPoly(o.flat(), x, y)) m[y * W + x] = 1;
    return m;
  };

  it('fill what a point-by-point test fills, also outlines that cross themselves or leave the picture', () => {
    const r = random(3);
    for (let k = 0; k < 60; k++) {
      const n = 3 + Math.floor(r() * 12);
      const o = Array.from({ length: n }, (): Vec2 => [r() * 150 - 30, r() * 130 - 30]);
      const got = new Uint8Array(W * H);
      fillPolygons(got, W, H, [o]);
      expect(got, `outline ${k}`).toEqual(slow([o]));
      const box = polygonBox(o, W, H);
      const all = new Uint8Array(W * H);
      if (box) for (let y = 0; y < box.bh; y++) for (let x = 0; x < box.bw; x++) all[(y + box.y0) * W + x + box.x0] = box.m[y * box.bw + x]!;
      expect(all, `box of outline ${k}`).toEqual(got);
    }
  });

  it('several outlines add up; corners on whole pixels and level edges are filled', () => {
    const a: Vec2[] = [
      [10, 10],
      [30, 10],
      [30, 25],
      [10, 25],
    ];
    const b = a.map(([x, y]): Vec2 => [x + 12, y + 8]);
    const got = new Uint8Array(W * H);
    fillPolygons(got, W, H, [a, b]);
    // The rows with y0 ≤ y < y1, both end columns.
    for (const [x, y] of [
      [10, 10],
      [30, 10],
      [20, 24],
      [42, 32],
    ] as Vec2[])
      expect(got[y * W + x], `${x}, ${y}`).toBe(1);
    for (const [x, y] of [
      [9, 12],
      [31, 12],
      [20, 9],
      [12, 26],
      [43, 30],
    ] as Vec2[])
      expect(got[y * W + x], `${x}, ${y}`).toBe(0);
  });

  it('nothing to fill: no picture, two points, not a number', () => {
    const got = new Uint8Array(W * H);
    fillPolygons(got, W, H, [
      [
        [1, 1],
        [50, 50],
      ],
      [
        [NaN, 1],
        [50, NaN],
        [20, 60],
      ],
      [
        [200, 10],
        [260, 10],
        [230, 60],
      ],
    ]);
    expect(got.some((v) => v)).toBe(false);
    expect(
      polygonBox(
        [
          [200, 10],
          [260, 10],
          [230, 60],
        ],
        W,
        H,
      ),
    ).toBeNull();
  });
});

describe('fieldRow', () => {
  const field = (gw: number, gh: number, cell: number): LightField => {
    const r = random(gw * 31 + gh);
    return { cell, gw, gh, rgb: Float32Array.from({ length: gw * gh * 3 }, () => 100 + 120 * r()) } as LightField;
  };

  it('gives what fieldAt gives at every point, on small and odd grids too', () => {
    for (const [gw, gh, cell, w, h] of [
      [12, 9, 16, 187, 141],
      [5, 4, 13.5, 61, 50],
      [2, 2, 40, 77, 80],
      [1, 6, 30, 30, 170],
      [6, 1, 30, 170, 30],
      [1, 1, 50, 40, 40],
    ] as Array<[number, number, number, number, number]>) {
      const lf = field(gw, gh, cell);
      const out = new Float32Array(w * 3);
      let off = 0;
      for (let y = 0; y < h; y++) {
        out.fill(-1);
        fieldRow(lf, y, w, out);
        for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) off = Math.max(off, Math.abs(out[x * 3 + c]! - fieldAt(lf, x, y)[c]!));
      }
      expect(off, `${gw} × ${gh}`).toBeLessThan(0.001);
    }
  });

  it('starts at the given column and leaves the ones before alone', () => {
    const lf = field(12, 9, 16);
    const all = new Float32Array(187 * 3);
    const part = new Float32Array(187 * 3).fill(-1);
    fieldRow(lf, 60, 187, all);
    fieldRow(lf, 60, 187, part, 70);
    expect(part.subarray(0, 210).every((v) => v === -1)).toBe(true);
    expect(part.subarray(210)).toEqual(all.subarray(210));
  });

  it('ends on a broken field too', () => {
    const lf = { ...field(4, 4, 10), cell: NaN };
    fieldRow(lf, 3, 40, new Float32Array(120));
  });
});

describe('shrinkRgb', () => {
  it('is the area average under each small pixel, and its darkest photo pixel', () => {
    const r = random(9);
    for (const [W, H, f, gap] of [
      [53, 41, 2.37, 0],
      [40, 33, 1, 12],
      [47, 31, 1.31, 4],
      [64, 48, 4, 0],
      [35, 35, 6.9, 8],
    ] as Array<[number, number, number, number]>) {
      const stride = W * 4 + gap;
      const data = Uint8Array.from({ length: stride * H }, () => Math.floor(r() * 256));
      const s = shrinkRgb({ data, width: W, height: H, stride }, f);
      expect([s.width, s.height]).toEqual([Math.floor(W / f), Math.floor(H / f)]);
      for (let y = 0; y < s.height; y++)
        for (let x = 0; x < s.width; x++) {
          const sum = [0, 0, 0];
          let area = 0;
          let low = 255;
          for (let v = Math.floor(y * f); v < Math.min(H, (y + 1) * f - 1e-6); v++)
            for (let u = Math.floor(x * f); u < Math.min(W, (x + 1) * f - 1e-6); u++) {
              const a = (Math.min(u + 1, (x + 1) * f) - Math.max(u, x * f)) * (Math.min(v + 1, (y + 1) * f) - Math.max(v, y * f));
              const p = v * stride + u * 4;
              for (let c = 0; c < 3; c++) sum[c]! += a * data[p + c]!;
              low = Math.min(low, (data[p]! + 2 * data[p + 1]! + data[p + 2]!) / 4);
              area += a;
            }
          const i = y * s.width + x;
          for (let c = 0; c < 3; c++) expect(Math.abs(s.rgb[i * 3 + c]! - sum[c]! / area), `${f}: ${x}, ${y}`).toBeLessThan(0.51);
          expect(Math.abs(s.minY[i]! - low), `${f}: darkest at ${x}, ${y}`).toBeLessThan(0.51);
        }
    }
  });
});
