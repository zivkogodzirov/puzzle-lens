/**
 * A nearly finished puzzle with a big pale sky (M10 part 11), the whole way through the app: "Photograph the puzzle so far", what the photo
 * helper reads, what the result says and marks, and what is saved. A drawn photo: the sky hardly differs from the table. The rules
 * themselves: test/unit/cv-puzzle-net.test.ts, cv-empty-cells.test.ts, cv-on-puzzle.test.ts and app-scan-words.test.ts.
 */
import type { Page } from '@playwright/test';
import { createCanvas } from '@napi-rs/canvas';
import { colourful, drawPuzzle, lay } from '../helpers/drawnPuzzle';
import { cutPiece } from '../helpers/drawnTable';
import { test, expect, gotoScreen } from './fixtures';

const ID = 'finished-sky';
const SIZE = { cols: 12, rows: 13, cell: 73, margin: 2.2 };
/** One alone and two side by side in the sky, and nine together below it. */
const HOLES: Array<[number, number]> = [[2, 1], [6, 2], [7, 2], ...[8, 9, 10].flatMap((r) => [3, 4, 5].map((c): [number, number] => [c, r]))];

/** The puzzle's photo. One piece of its sky has almost the table's colour: it can't be told from a hole. `loose`: a piece lies in the holes. */
function photo(loose: boolean): Buffer {
  const { img, corners } = drawPuzzle({
    ...SIZE,
    holes: HOLES,
    print: (c, r) => (r >= 7 ? colourful(c, r) : { rgb: c === 9 && r === 4 ? [235, 232, 231] : [240, 238, 246], grain: 1.5 }),
  });
  const [x, y] = corners[0]!;
  if (loose) lay(img, [cutPiece(11, [Math.round(x + 4.6 * SIZE.cell), Math.round(y + 9.4 * SIZE.cell)], 30, [120, 84, 62])]);
  const canvas = createCanvas(img.width, img.height);
  const pixels = canvas.getContext('2d').createImageData(img.width, img.height);
  pixels.data.set(img.data);
  canvas.getContext('2d').putImageData(pixels, 0, 0);
  return canvas.encodeSync('jpeg', 95);
}

/** The puzzle's saved empty spots. */
const openSpots = (page: Page) =>
  page.evaluate(async (id) => {
    const req = indexedDB.open('puzzle-lens');
    const db = await new Promise<IDBDatabase>((res) => (req.onsuccess = () => res(req.result)));
    const p = await new Promise<{ openSpots?: { gaps: Array<[number, number]> } | null }>((res) => {
      const q = db.transaction('projects').objectStore('projects').get(id);
      q.onsuccess = () => res(q.result as never);
    });
    db.close();
    return p.openSpots?.gaps.map(String).sort() ?? null;
  }, ID);

// (WebKit keeps pictures in its database only with a profile on the disk.)
test.use({ fakeCameraOptions: { width: 640, height: 480, fps: 4 }, persistentStorage: true });
test.setTimeout(180_000);

test('is read whole, with its holes and the spot that can’t be told; with a piece lying in its holes nothing is saved', async ({ page }) => {
  await gotoScreen(page, '');
  await page.evaluate(async (id) => {
    const req = indexedDB.open('puzzle-lens');
    const db = await new Promise<IDBDatabase>((res) => (req.onsuccess = () => res(req.result)));
    await new Promise<void>((res) => {
      const tx = db.transaction('projects', 'readwrite');
      tx.objectStore('projects').put({
        id,
        name: 'Pale sky',
        createdAt: 1,
        updatedAt: 2,
        pieceCount: 156,
        grid: { cols: 12, rows: 13, source: 'suggested' },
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
  }, ID);
  await page.evaluate((id) => (location.hash = `#/puzzle/${id}/picture`), ID);
  const note = page.getByTestId('scan-note');
  const title = note.locator('.ui-sheet-title');

  // With a loose piece in the holes: read, but nothing saved.
  await page.getByTestId('photo-puzzle').click();
  await page.getByTestId('pick-photo-input').setInputFiles({ name: 'with-a-piece.jpg', mimeType: 'image/jpeg', buffer: photo(true) });
  await expect(title).toHaveText('Finished puzzle: 12 × 13', { timeout: 90_000 });
  await expect(note).toContainText('One or more loose pieces lie in the holes of the puzzle');
  await expect(note).toContainText('the empty spots were not saved');
  expect(await openSpots(page)).toBeNull();
  await page.getByTestId('result-another').click();
  await expect(note).toBeHidden();

  // Without it: every hole is found, saved and marked, and the one spot that can't be told, too.
  await page.getByTestId('pick-photo-input').setInputFiles({ name: 'puzzle.jpg', mimeType: 'image/jpeg', buffer: photo(false) });
  await expect(title).toHaveText('Finished puzzle: 12 × 13', { timeout: 90_000 });
  await expect(note).toContainText('Saved these 12 empty spots');
  await expect(note).toContainText("the app can't tell if a piece is missing there. Please look yourself (dashed yellow square on the last photo).");
  expect(await openSpots(page)).toEqual(HOLES.map(String).sort());
  await page.getByTestId('result-see-photo').click();
  const seen = page.getByTestId('photo-result');
  await expect(seen.locator('polygon.res-outline.res-gap')).toHaveCount(12);
  await expect(seen.locator('polygon.res-outline.res-maybe')).toHaveCount(1);
  await expect(seen.getByTestId('photo-legend')).toContainText('Can’t tell');
  await page.screenshot({ path: test.info().outputPath('finished-sky.png') });
});
