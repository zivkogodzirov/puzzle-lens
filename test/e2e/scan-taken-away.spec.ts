/**
 * What changes on the table between two photos (M10 parts 5 and 6), the whole way through the app: what the Scan screen sends to the
 * photo helper (the known outlines) and what it does with the answer. Pieces taken away: the second photo shows their spots empty, so they
 * are no longer on the list, a pale piece as well as a dark one, also from a little further away. New pieces that touch: told apart, on the
 * list and on the photo. Touching ones that couldn't be told apart, spread apart later: single pieces on the list, without the group. The
 * rules themselves: test/unit/cv-outline-check.test.ts, cv-scan-pale.test.ts, cv-touching-later.test.ts and project-catalog.test.ts.
 */
import type { Page } from '@playwright/test';
import { createCanvas } from '@napi-rs/canvas';
import { DARK, drawTable, piece, type Point, type Rgb } from '../helpers/drawnTable';
import { test, expect, gotoScreen } from './fixtures';

const PALE: Rgb = [212, 194, 190];
/** 30 pieces, not quite in line; every second one pale. */
const AT: Point[] = [0, 1, 2, 3, 4].flatMap((j) =>
  [0, 1, 2, 3, 4, 5].map((i): Point => [170 + i * 240 + 17 * ((j * 3 + i * 5) % 5), 140 + j * 225 + 13 * ((j * 2 + i * 3) % 7)]),
);

/**
 * The table with some of its pieces elsewhere or gone (null), everything moved by (dx, dy), as a photo `scale` × as big as drawn. `bare`:
 * these have no dark side and no shadow, so that no line shows between two of them that touch.
 */
function photo(other: Record<number, Point | null>, [dx, dy]: Point, scale: number, bare: number[] = []): Buffer {
  const things = AT.flatMap((usual, i) => {
    const at = other[i] === undefined ? usual : other[i];
    return at ? [piece([at[0] + dx, at[1] + dy], i % 2 ? PALE : DARK, bare.includes(i) ? { rim: undefined, shadow: undefined } : {})] : [];
  });
  const img = drawTable(things);
  const drawn = createCanvas(img.width, img.height);
  const pixels = drawn.getContext('2d').createImageData(img.width, img.height);
  pixels.data.set(img.data);
  drawn.getContext('2d').putImageData(pixels, 0, 0);
  const out = createCanvas(img.width * scale, img.height * scale);
  out.getContext('2d').drawImage(drawn, 0, 0, out.width, out.height);
  return out.encodeSync('jpeg', 92);
}

/** A puzzle with nothing scanned yet, on its Scan screen. */
async function openScan(page: Page, id: string): Promise<void> {
  await gotoScreen(page, '');
  await page.evaluate(async (id) => {
    const req = indexedDB.open('puzzle-lens');
    const dbh = await new Promise<IDBDatabase>((res) => (req.onsuccess = () => res(req.result)));
    await new Promise<void>((res) => {
      const tx = dbh.transaction('projects', 'readwrite');
      tx.objectStore('projects').put({
        id,
        name: 'Between two photos',
        createdAt: 1,
        updatedAt: 2,
        pieceCount: 30,
        grid: { cols: 6, rows: 5, source: 'suggested' },
        box: null,
        markerMap: null,
        tableModel: null,
        piecePitch: null,
        setupStep: 6,
        tracking: 'pieces',
      });
      tx.oncomplete = () => res();
    });
    dbh.close();
  }, id);
  await page.evaluate((id) => (location.hash = `#/puzzle/${id}`), id);
  await page.getByTestId('scan-pieces').click();
}

/** The puzzle's pieces on the table, as saved: how many, how many of them are groups of touching pieces, and how many pictures of pieces there are. */
const saved = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const req = indexedDB.open('puzzle-lens');
    const dbh = await new Promise<IDBDatabase>((res) => (req.onsuccess = () => res(req.result)));
    const tx = dbh.transaction(['pieces', 'blobs']);
    const all = tx.objectStore('pieces').getAll();
    const blobs = tx.objectStore('blobs').getAllKeys();
    await new Promise((res) => (tx.oncomplete = res));
    dbh.close();
    const rows = (all.result as Array<{ projectId: string; status: string; flags: { clump?: boolean } }>).filter(
      (p) => p.projectId === id && p.status === 'table',
    );
    return [rows.length, rows.filter((p) => p.flags.clump).length, blobs.result.filter((k) => String(k).startsWith(`p:${id}:thumb-`)).length];
  }, id);

test.describe('the table changes between two photos', () => {
  test.use({ fakeCameraOptions: { width: 1280, height: 960, fps: 4 }, persistentStorage: true });
  test.setTimeout(240_000);

  /** Chooses the next photo; after the first one the camera changes to close-ups by itself. */
  const choose = async (page: Page, n: number, buffer: Buffer) => {
    if (n > 1) {
      await page.getByTestId('result-another').click();
      await expect(page.getByTestId('scan-note')).toBeHidden();
      await page.getByTestId('mode-overview').click();
    }
    await page.getByTestId('pick-photo-input').setInputFiles({ name: `IMG_000${n}.jpeg`, mimeType: 'image/jpeg', buffer });
  };

  test('a pale and a dark piece taken away: no longer where they were, and off the list', async ({ page }) => {
    await openScan(page, 'e2e-away');
    const note = page.getByTestId('scan-note');
    await choose(page, 1, photo({}, [0, 0], 2));
    await expect(note).toContainText('Found 30 pieces', { timeout: 150_000 });
    // The pale ones are outlined right, so they need no "?" (15 of the 30 had one before).
    expect(Number((await note.innerText()).match(/(\d+) ready/)![1])).toBeGreaterThanOrEqual(25);

    await choose(page, 2, photo({ 7: null, 16: null }, [40, -25], 1.5));
    await expect(note).toContainText('Found 28 pieces', { timeout: 150_000 });
    await expect(note).toContainText('0 new, 28 seen before');
    await expect(note).toContainText('2 pieces are no longer where they were');
    await page.getByTestId('result-another').click();
    await expect(page.getByTestId('scan-count')).toHaveText('28 pieces found');
  });

  /** The outlines on the photo, in all and those of touching pieces. */
  const drawn = async (page: Page) => {
    await page.getByTestId('result-see-photo').click();
    const all = page.locator('[data-testid="photo-result"] polygon.res-outline');
    await expect(all.first()).toBeVisible();
    const n = [await all.count(), await page.locator('[data-testid="photo-result"] polygon.res-clump').count()];
    await page.getByTestId('photo-done').click();
    return n;
  };

  test('new pieces that touch each other or a known one: told apart, on the list and on the photo', async ({ page }) => {
    await openScan(page, 'e2e-touch');
    const note = page.getByTestId('scan-note');
    await choose(page, 1, photo({ 7: null, 8: null, 14: null }, [0, 0], 2));
    await expect(note).toContainText('Found 27 pieces', { timeout: 150_000 });

    // The knob of one against the other's side; and a third one's against the side of the known piece 21.
    const [x, y] = AT[8]!;
    const [u, v] = AT[21]!;
    await choose(page, 2, photo({ 7: [u - 88, v], 8: [x, y], 14: [x + 88, y] }, [15, 10], 2));
    await expect(note).toContainText('Found 30 pieces', { timeout: 60_000 });
    await expect(note).toContainText('3 new, 27 seen before');
    await expect(note).not.toContainText('pieces touch');
    await expect.poll(() => saved(page, 'e2e-touch')).toEqual([30, 0, 30]);
    expect(await drawn(page)).toEqual([30, 0]);

    // Also with a piece gone (a dark one, put into the puzzle): the pale piece 25, pushed against piece 23 from across the table, is known again.
    const [s, t] = AT[23]!;
    await choose(page, 3, photo({ 7: [u - 88, v], 8: [x, y], 14: [x + 88, y], 26: null, 25: [s - 88, t] }, [-10, 5], 2));
    await expect(note).toContainText('Found 29 pieces', { timeout: 60_000 });
    await expect(note).toContainText('0 new, 29 seen before');
    await expect(note).toContainText('1 piece was moved');
    await expect(note).toContainText('1 piece is no longer where it was');
    await expect(note).not.toContainText('pieces touch');
  });

  test('two touching pieces spread apart: single pieces, and the group is off the list', async ({ page }) => {
    await openScan(page, 'e2e-spread');
    const note = page.getByTestId('scan-note');
    await choose(page, 1, photo({ 7: null, 8: null, 14: null }, [0, 0], 2));
    await expect(note).toContainText('Found 27 pieces', { timeout: 150_000 });

    // Two more dark ones, the knob of one against the other's side and no line between them; and a dark one is taken away. All look alike:
    // it could be one of these two, so they stay together.
    const [x, y] = AT[7]!;
    await choose(page, 2, photo({ 7: null, 8: [x, y], 14: [x + 88, y], 26: null }, [0, 0], 2, [8, 14]));
    await expect(note).toContainText('Found about 28 pieces', { timeout: 60_000 });
    await expect(note).toContainText('1 spot where pieces touch');
    await expect(note).toContainText('1 piece is no longer where it was');
    await expect.poll(() => saved(page, 'e2e-spread')).toEqual([27, 1, 28]);
    expect(await drawn(page)).toEqual([27, 1]);

    // Both pushed 11 mm away from there, and that one is back in its place.
    await choose(page, 3, photo({ 7: null, 8: [x - 44, y], 14: [x + 132, y] }, [15, 10], 2));
    await expect(note).toContainText('Found 29 pieces', { timeout: 60_000 });
    await expect(note).not.toContainText('no longer where');
    await expect.poll(() => saved(page, 'e2e-spread')).toEqual([29, 0, 29]);
    await page.getByTestId('result-another').click();
    await expect(page.getByTestId('scan-count')).toHaveText('29 pieces found');
  });
});
