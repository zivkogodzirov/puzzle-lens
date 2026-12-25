/**
 * Photos with a gain map (HDR), as iPhones take them. WebKit's createImageBitmap brightens such a photo until a cream table is pure white,
 * and the pieces on it are gone; the app takes the gain map out of the file first (src/cv/plainPhoto.ts; its rules: test/unit/cv-plain-photo.test.ts).
 * All pictures here are drawn. Where a browser doesn't brighten them or can't open a HEIC (WebKit on Linux), these tests still hold.
 */
import type { Page } from '@playwright/test';
import { createCanvas } from '@napi-rs/canvas';
import { plainPhoto } from '../../src/cv/plainPhoto';
import { drawnHeic } from '../helpers/drawnHeic';
import { hdrJpeg } from '../helpers/hdrJpeg';
import { generatePuzzle, renderScene } from '../synth/index';
import { test, expect, gotoScreen } from './fixtures';

/** A gain map that brightens the whole picture alike. */
function evenMap(w: number, h: number): Buffer {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  return canvas.toBuffer('image/jpeg', 90);
}

/** The share of pure white, and how far apart the two pictures are at most: a file as createImageBitmap opens it, and as an <img> shows it. */
const compare = (page: Page, file: Buffer, type: string) =>
  page.evaluate(
    async ({ b64, type }) => {
      const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type });
      const pixels = (src: CanvasImageSource, w: number, h: number): Uint8ClampedArray => {
        const ctx = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d')!;
        ctx.drawImage(src, 0, 0);
        return ctx.getImageData(0, 0, w, h).data;
      };
      const img = new Image();
      img.src = URL.createObjectURL(blob);
      try {
        await img.decode();
      } catch {
        return null; // this browser can't open such a file at all
      }
      const bmp = await createImageBitmap(blob);
      const a = pixels(bmp, bmp.width, bmp.height);
      const b = pixels(img, img.naturalWidth, img.naturalHeight);
      let white = 0;
      let apart = a.length === b.length ? 0 : 255;
      for (let i = 0; i < a.length; i++) {
        if (i % 4 === 0 && Math.min(a[i]!, a[i + 1]!, a[i + 2]!) >= 253) white += 4 / a.length;
        apart = Math.max(apart, Math.abs(a[i]! - (b[i] ?? 0)));
      }
      return { white, apart };
    },
    { b64: file.toString('base64'), type },
  );

test('a photo without its gain map opens as the plain picture that is shown on the screen', async ({ page }) => {
  await gotoScreen(page, '');
  const canvas = createCanvas(640, 448);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgb(205, 196, 180)';
  ctx.fillRect(0, 0, 640, 448);
  ctx.fillStyle = 'rgb(90, 60, 40)';
  ctx.fillRect(80, 80, 160, 160);
  const files: Array<[string, Buffer, string]> = [
    ['JPEG', hdrJpeg(canvas.toBuffer('image/jpeg', 95), evenMap(320, 224)), 'image/jpeg'],
    ['HEIC, standard', drawnHeic.iso(), 'image/heic'],
    ['HEIC, Apple', drawnHeic.apple(), 'image/heic'],
  ];
  for (const [name, file, type] of files) {
    const before = await compare(page, file, type);
    test.info().annotations.push({ type: name, description: before ? `as it is: ${(100 * before.white).toFixed(1)} % pure white` : "can't be opened here" });
    if (!before && type === 'image/heic') continue;
    const plain = Buffer.from(await (await plainPhoto(new Blob([Uint8Array.from(file)], { type }))).arrayBuffer());
    const after = await compare(page, plain, type);
    expect(after, name).not.toBeNull();
    expect(after!.white, name).toBe(0);
    expect(after!.apart, name).toBeLessThanOrEqual(1);
  }
});

test.describe('in the app', () => {
  test.use({ fakeCameraOptions: { width: 1280, height: 960, fps: 4 }, persistentStorage: true });
  test.setTimeout(240_000);

  test('the pieces on a cream table are found on a photo with a gain map', async ({ page }) => {
    const puzzle = generatePuzzle({ cols: 8, rows: 6, cellMm: [17.8, 19.4], seed: 12 });
    const { jpeg, truth } = await renderScene({
      puzzle,
      seed: 44,
      markers: [],
      layout: { areaMm: [600, 450], originMm: [100, 80] },
      camera: { x: 400, y: 305, heightMm: 680, tiltDeg: 1, imageSize: [4032, 3024] },
      light: { dirDeg: 200 },
      table: { rgb: [205, 196, 180] },
    });
    const visible = truth.pieces.filter((p) => !p.faceDown && p.visibleShare > 0.99).length;
    await gotoScreen(page, '');
    await page.evaluate(async () => {
      const req = indexedDB.open('puzzle-lens');
      const db = await new Promise<IDBDatabase>((res) => (req.onsuccess = () => res(req.result)));
      await new Promise<void>((res) => {
        const tx = db.transaction('projects', 'readwrite');
        tx.objectStore('projects').put({
          id: 'e2e-hdr',
          name: 'Gain map',
          createdAt: 1,
          updatedAt: 2,
          pieceCount: 48,
          grid: { cols: 8, rows: 6, source: 'suggested' },
          box: null,
          markerMap: null,
          tableModel: null,
          piecePitch: null,
          setupStep: 6,
          tracking: 'pieces',
        });
        tx.oncomplete = () => res();
      });
      db.close();
    });
    await page.evaluate(() => (location.hash = '#/puzzle/e2e-hdr'));
    await page.getByTestId('scan-pieces').click();
    await expect(page.getByTestId('pick-photo')).toBeVisible();
    const buffer = hdrJpeg(jpeg, evenMap(2016, 1512), 3);
    await page.getByTestId('pick-photo-input').setInputFiles({ name: 'IMG_0001.jpeg', mimeType: 'image/jpeg', buffer });
    await expect(page.getByTestId('scan-note')).toContainText('Found', { timeout: 150_000 });
    const n = Number((await page.getByTestId('scan-count').innerText()).match(/\d+/)![0]);
    // (With the gain map left in, 22 of the 47 are found.)
    expect(n).toBeGreaterThanOrEqual(Math.floor(0.85 * visible));
    expect(n).toBeLessThanOrEqual(visible + 3);
  });
});
