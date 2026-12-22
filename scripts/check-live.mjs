/**
 * Checks the live site after a release: can a phone really get this version?
 *
 *   npm run check:live                 (the app's own address)
 *   npm run check:live -- <address>    (another copy of the site)
 *
 *   1. Every file the app stores for offline use (the list in sw.js) is served, and is the one in dist/ when
 *      dist/ holds the same build.
 *   2. A first visit stores them all, and the app's offline part (the service worker) becomes active.
 *
 * Why (2026-12-22): from M10 part 1 to part 3 the published folder lacked `.nojekyll`. GitHub Pages then leaves out
 * files whose names start with "_" (here two `assets/__vite-browser-external-*.js`), the service worker's list has
 * them, and one missing file is enough for the install to be thrown away. A first visit looked fine, but an app
 * already on a phone kept its old version and never showed "A new version of Puzzle Lens is ready".
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { webkit } from '@playwright/test';

const SITE = (process.argv[2] ?? 'https://zivkogodzirov.github.io/puzzle-lens/').replace(/\/*$/, '/');
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const problems = [];

const get = (path) => fetch(new URL(path, SITE), { cache: 'no-store' });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ---------- 1. The files ----------
const index = await (await get('index.html')).text();
const entry = index.match(/assets\/index-[\w-]+\.js/)?.[0];
const version = entry && (await (await get(entry)).text()).match(/\d+\.\d+\.\d+\+[0-9a-f]{7,}/)?.[0];
console.log(`${SITE}  version ${version ?? 'not found'}`);
if (!version) problems.push('no version found in the live app');

const sw = Buffer.from(await (await get('sw.js')).arrayBuffer());
const files = [...new Set([...sw.toString().matchAll(/url:"([^"]+)"/g)].map((m) => m[1]))];
if (!files.length) problems.push('no list of files found in sw.js');
const sameBuild = existsSync(`${DIST}sw.js`) && sha(readFileSync(`${DIST}sw.js`)) === sha(sw);
await Promise.all(
  files.map(async (file) => {
    const res = await get(file);
    const body = Buffer.from(await res.arrayBuffer());
    if (res.status !== 200) problems.push(`${file}: not served (${res.status})`);
    else if (sameBuild && sha(body) !== sha(readFileSync(DIST + file))) problems.push(`${file}: not the one in dist/`);
  }),
);
console.log(
  `${files.length} files in the offline list${sameBuild ? ', compared with dist/' : ' (dist/ is another build or missing: only looked whether they are served)'}`,
);

// ---------- 2. A first visit ----------
const browser = await webkit.launch();
try {
  const page = await browser.newPage();
  await page.goto(SITE);
  const state = await page.evaluate(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve('not installed after 60 s'), 60_000);
        void navigator.serviceWorker.ready.then(({ active }) => {
          const look = () => active.state === 'activated' && resolve('active');
          look();
          active.addEventListener('statechange', look);
        });
      }),
  );
  console.log(`offline part: ${state}`);
  if (state !== 'active') problems.push(`the app can't store itself: ${state}. Phones that have the app stay on their old version`);
} finally {
  await browser.close();
}

for (const p of problems) console.error(`PROBLEM: ${p}`);
console.log(problems.length ? 'NOT fine: phones may not get this version.' : 'Fine: phones get this version.');
process.exitCode = problems.length ? 1 : 0;
