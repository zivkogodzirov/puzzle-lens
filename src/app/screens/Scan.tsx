import { settings } from '../settings';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { go, routeArg, routeSub } from '../router';
import { readerWorker, restartReader, trackerWorker } from '../workers';
import { TableCamera, type CaptureMeta } from '../components/TableCamera';
import { TopBar } from '../components/TopBar';
import { plural } from '../words';
import { aboutPieces, piecesHeld } from '../pieceCounts';
import { cameraState } from '../../camera/camera';
import { snapBusy } from '../../camera/snap';
import { deleteBlob, getProject, newId, projectBlobId, putBlob, updateProject } from '../../project/store';
import { measurePitch, planMerge } from '../../project/catalog';
import { snapsOfBatch } from '../../project/batches';
import { markFromFinishedPhoto } from '../../project/placedFromPhoto';
import { Coverage, sortingArea, type Area } from '../../scan/coverage';
import { FREE_RULES, markerCentres, type CaptureKind } from '../../scan/autoCapture';
import { currentPieceList, piecesAfterMerge, readPieceList, writeMerge, type PieceList } from '../../scan/pieceReads';
import { applyH, invertH } from '../../geo/homography';
import { db } from '../../db/db';
import type { Grid, Mat3, PhotoQuality, PieceRow, Project, SnapRow, Vec2 } from '../../project/types';
import type { FoundPiece } from '../../cv/pieceFinder';
import { coinById, MK_COINS, type CoinType } from '../../cv/coin';
import { DEFAULT_PITCH_MM } from '../../cv/pieceFinder';
import { plainPhoto } from '../../cv/plainPhoto';
import { REAL_PIECE_AREA_SHARE } from '../../cv/scanMarkerless';
import { CoverageMap, PhotoResult, type OutlineFlag } from '../components/ScanMaps';
import { shownCounts, shownOutlines, shownPieces, type ShownPiece } from '../photoPieces';
import type { FinishedCheck, FreeScanReply } from '../../shared/apis';
import { logError, logInfo } from '../../log/logger';
import { errorWords } from './puzzle/shared';
import { Callout } from '../ui/Callout';
import { Icon } from '../ui/icons';
import { ResultSheet, ScanWait, ShutterFlash, type Frozen, type WaitStage } from '../components/ScanResult';
import {
  blockedResult,
  errorResult,
  fewResult,
  noMarkerResult,
  nothingResult,
  piecesResult,
  unmatchedResult,
  type ResultTone,
  type ScanResult,
} from '../scanResult';
import { hapticTick, playShutterSound, primeFeedback } from '../feedback';
import { IconButton } from '../ui/Button';
import { Sheet } from '../ui/Sheet';

const SCAN_TIMEOUT_MS = 120_000;

/** An outline on the photo of the result ("See photo"), in the preview's px. */
type PhotoOutline = { points: number[]; flag: OutlineFlag };

/** One scan photo's result, whichever way it was placed (markers or pieces). */
interface Unified {
  pieces: FoundPiece[];
  thumbs: Array<Blob | null>;
  /** Placement patches (marker-free scans only). */
  patches?: FreeScanReply['patches'];
  imgToTable: number[] | null;
  /** Known pieces whose spot this photo shows empty (marker-free scans only). */
  gone?: string[];
  pxPerMm: number | null;
  reasons: string[];
  width: number;
  height: number;
  quality: PhotoQuality;
}
/** How many scan photos keep their full-size picture. */
const KEEP_FULL_PHOTOS = 10;

/** Drops the full-size photo of all but the newest KEEP_FULL_PHOTOS scans (the snap records stay). */
async function pruneFullPhotos(projectId: string): Promise<void> {
  const scans = (await db().snaps.where('projectId').equals(projectId).toArray()).filter((s) => (s.kind === 'overview' || s.kind === 'detail') && s.blobId);
  scans.sort((a, b) => b.ts - a.ts);
  for (const s of scans.slice(KEEP_FULL_PHOTOS)) {
    await deleteBlob(s.blobId!);
    await db().snaps.update(s.id, { blobId: null });
  }
}

/** Pixels per mm at the image centre of a photo → table mapping. */
function pxPerMmOf(imgToTable: number[], width: number, height: number): number {
  const c: Vec2 = [(width - 1) / 2, (height - 1) / 2];
  const a = applyH(imgToTable, c);
  const b = applyH(imgToTable, [c[0] + 100, c[1]]);
  return 100 / Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** The area to cover with close-ups: inside the markers, or (marker-free) around the pieces found. */
function scanArea(project: Project, pieces: PieceRow[]): Area | null {
  if (project.tracking === 'markers') return project.markerMap ? sortingArea(project.markerMap) : null;
  const on = pieces.filter((p) => p.status === 'table' || p.status === 'pending');
  if (!on.length) return null;
  // 2nd–98th percentile, so one misplaced piece can't stretch the area; at most 1.5 m a side.
  const q = (v: number[], f: number) => v.slice().sort((a, b) => a - b)[Math.min(v.length - 1, Math.max(0, Math.round(f * (v.length - 1))))]!;
  const xs = on.map((p) => p.table.x);
  const ys = on.map((p) => p.table.y);
  const m = 20;
  const cx = q(xs, 0.5);
  const cy = q(ys, 0.5);
  const clamp = (v: number, c: number) => Math.max(c - 750, Math.min(c + 750, v));
  return { x0: clamp(q(xs, 0.02) - m, cx), y0: clamp(q(ys, 0.02) - m, cy), x1: clamp(q(xs, 0.98) + m, cx), y1: clamp(q(ys, 0.98) + m, cy) };
}

/** Rebuilds the close-up coverage from the puzzle's earlier close-ups. */
function coverageFrom(project: Project, snaps: SnapRow[], pieces: PieceRow[]): Coverage | null {
  const area = scanArea(project, pieces);
  if (!area) return null;
  // Marker-free close-ups are judged by the live size estimate (≥ 7.5 px/mm), so count them from there.
  const cov = new Coverage(area, project.tracking === 'markers' ? 8.5 : 7.5);
  for (const s of snaps) {
    if (s.kind !== 'detail' || !s.imgToTable) continue;
    const H = invertH(s.imgToTable);
    if (H) cov.addPhoto(H, { width: s.width, height: s.height }, pxPerMmOf(s.imgToTable, s.width, s.height));
  }
  return cov;
}

/** Scales one photo's marker-free result by k (estimate mm → true mm). */
function scaleFoundPieces(f: { pieces: FoundPiece[]; imgToCatalog: number[] | null; pxPerMm: number | null }, k: number): void {
  for (const p of f.pieces) {
    p.outlineMm = p.outlineMm.map((v) => v * k);
    p.centreMm = [p.centreMm[0] * k, p.centreMm[1] * k];
    p.areaMm2 *= k * k;
    p.sizeMm = [p.sizeMm[0] * k, p.sizeMm[1] * k];
  }
  if (f.imgToCatalog) f.imgToCatalog = [0, 1, 2].flatMap((row) => [0, 1, 2].map((col) => (row < 2 ? k : 1) * f.imgToCatalog![row * 3 + col]!));
  if (f.pxPerMm) f.pxPerMm /= k;
}

/** Rescales a puzzle's whole catalog and its photos' table mappings by k (one transaction). */
async function rescaleCatalog(projectId: string, k: number): Promise<void> {
  await db().transaction('rw', db().pieces, db().snaps, async () => {
    await db()
      .pieces.where('projectId')
      .equals(projectId)
      .modify((p) => {
        p.table = { ...p.table, x: p.table.x * k, y: p.table.y * k };
        p.outlineMm = p.outlineMm.map((v) => v * k);
        p.areaMm2 *= k * k;
        p.sizeMm = [p.sizeMm[0] * k, p.sizeMm[1] * k];
        p.bestPxPerMm /= k;
      });
    await db()
      .snaps.where('projectId')
      .equals(projectId)
      .modify((s) => {
        if (s.imgToTable) s.imgToTable = s.imgToTable.map((v, i) => (i < 6 ? v * k : v));
      });
  });
}

/**
 * Scanning pieces (PLAN §1 steps 1–3): one overview photo finds every piece and its colours; then
 * close-ups (2×) cover the table for shape reading. Each photo is checked, placed on the table and
 * merged into the catalog; grey outlines show what has been found.
 */
/** A small copy of a photo for showing (about 1,200 px wide), or null where the browser can't resize while decoding. */
async function smallCopy(blob: Blob): Promise<HTMLCanvasElement | null> {
  try {
    const bmp = await createImageBitmap(await plainPhoto(blob), { resizeWidth: 1200, resizeQuality: 'medium' });
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d')?.drawImage(bmp, 0, 0);
    bmp.close();
    return c;
  } catch {
    return null;
  }
}

export function ScanScreen() {
  const id = routeArg.value;
  const [project, setProject] = useState<Project | null | undefined>(undefined);
  const [pieces, setPieces] = useState<PieceRow[]>([]);
  const [snaps, setSnaps] = useState<SnapRow[]>([]);
  const [kind, setKind] = useState<CaptureKind>('overview');
  const [busy, setBusy] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState<{
    width: number;
    height: number;
    pxPerMm: number;
  } | null>(null);
  const kindChosen = useRef(false);
  const [lastPhoto, setLastPhoto] = useState<{
    url: string;
    size: { width: number; height: number };
    outlines: PhotoOutline[];
  } | null>(null);
  // The photo viewer, and whether it was opened from the result sheet (Done then shows the sheet again).
  const [showPhoto, setShowPhoto] = useState<boolean | 'sheet'>(false);
  // M9 part 5 camera: the gear's sheet (coin and help), the map opened large, and the hidden photo picker.
  const [gearOpen, setGearOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const pickInput = useRef<HTMLInputElement>(null);
  // After a photo that couldn't be used, wait for a tap instead of firing again and again.
  const [autoPaused, setAutoPaused] = useState(false);
  // M9 part 5 result: the last photo's result, shown as a sheet (it replaces M8's note over the camera). No
  // photo takes itself while it is open; "Take another" (or a tap beside it) closes it.
  const [result, setResult] = useState<ScanResult | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  // The wait for a photo: from the shutter (or a chosen photo) to its result. `run` counts the photos, so the
  // result of a photo whose wait was cancelled is recognised and ignored when it arrives.
  const [wait, setWait] = useState<{ stage: WaitStage; since: number; frozen: Frozen | null } | null>(null);
  const run = useRef(0);
  const reading = useRef(false);
  // The camera picture at the shutter (the frozen photo while the photo is read), and the shutter's flash.
  const shutterFrame = useRef<{ canvas: HTMLCanvasElement; at: number } | null>(null);
  const [flash, setFlash] = useState(0);
  const frozenUrl = useRef<string | null>(null);
  /** Ends the wait (and lets go of a chosen photo's frozen copy). */
  const endWait = () => {
    reading.current = false;
    setWait(null);
    if (frozenUrl.current) URL.revokeObjectURL(frozenUrl.current);
    frozenUrl.current = null;
  };
  /** Shows a photo's result in the sheet. */
  const report = (r: ScanResult) => {
    setResult(r);
    setSheetOpen(true);
  };
  // The sound wakes on the first tap on this screen (iPhone Safari needs one), so a photo that takes itself has it too.
  useEffect(() => primeFeedback(), []);
  // The shutter (a tap, or a photo that takes itself): the flash, the sound and the tick, and the camera
  // picture kept as the frozen photo. A photo chosen from the library has none of these. Should the photo
  // fail (no result is read), the wait ends with it.
  const taking = snapBusy.value;
  useEffect(() => {
    if (!taking) {
      if (!reading.current) setWait(null);
      return;
    }
    const canvas = grabFrame();
    shutterFrame.current = canvas ? { canvas, at: performance.now() } : null;
    if (settings.soundsAndTaps.value) {
      setFlash((n) => n + 1);
      playShutterSound();
      hapticTick();
    }
    setResult(null);
    setSheetOpen(false);
    setWait({ stage: 'read', since: performance.now(), frozen: canvas ? { canvas } : null });
  }, [taking]);
  /** Sharpness of the good photos so far, per kind: a photo far below them is blurred. */
  const sharpSeen = useRef<Record<string, number[]>>({});
  const lastUrl = useRef<string | null>(null);
  lastUrl.current = lastPhoto?.url ?? null;
  useEffect(
    () => () => {
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
      if (frozenUrl.current) URL.revokeObjectURL(frozenUrl.current);
      // A photo still being read when the screen closes: its result is ignored.
      run.current++;
    },
    [],
  );

  useEffect(() => {
    if (!id) return;
    void (async () => {
      const p = await getProject(id);
      setProject(p ?? null);
      if (!p) return;
      const [ps, ss0] = await Promise.all([db().pieces.where('projectId').equals(id).toArray(), db().snaps.where('projectId').equals(id).toArray()]);
      // Only this batch's photos (M7): earlier batches show another table layout.
      const ss = snapsOfBatch(p, ss0);
      setPieces(ps);
      setSnaps(ss);
      // The close-up view size comes from the newest close-up, if any.
      const lastDetail = ss.filter((s) => s.kind === 'detail' && s.imgToTable).sort((a, b) => b.ts - a.ts)[0];
      if (lastDetail)
        setFrameSize({
          width: lastDetail.width,
          height: lastDetail.height,
          pxPerMm: pxPerMmOf(lastDetail.imgToTable!, lastDetail.width, lastDetail.height),
        });
      if (!kindChosen.current) setKind(settings.scanMode.value === 'full' && ps.some((q) => q.status === 'table') ? 'detail' : 'overview');
    })();
  }, [id]);

  const coverage = useMemo(() => (project ? coverageFrom(project, snaps, pieces) : null), [project, snaps, pieces]);
  const target = useMemo(() => {
    if (kind !== 'detail' || !coverage || !project) return null;
    // The close-up's view on the table: from the last close-up, or the 2× nominal at ~62 cm with the
    // phone upright (portrait photo: ~335 mm across, ~447 mm away from you).
    const view: Vec2 = frameSize ? [frameSize.width / frameSize.pxPerMm, frameSize.height / frameSize.pxPerMm] : [335, 447];
    return coverage.nextTarget(view, project.markerMap ? markerCentres(project.markerMap) : undefined);
  }, [kind, coverage, frameSize, project]);
  const viewMm: Vec2 | null = frameSize ? [frameSize.width / frameSize.pxPerMm, frameSize.height / frameSize.pxPerMm] : [335, 447];

  // The photo helper starts when the screen opens, so its start-up (loading OpenCV) is over before
  // the first photo instead of adding to its wait (M8 part 4, 2026-11-10). A warm-up read of a
  // made-up picture was tried as well: in Safari it made the first real photo slower, so it isn't done.
  // It waits for the live tracker (which the camera starts) to be ready, so the live view isn't
  // slowed down; after 3 s it starts anyway. A photo taken before that starts the helper itself.
  const canScan = Boolean(project && (project.tracking !== 'markers' || project.markerMap));
  useEffect(() => {
    if (!canScan) return;
    let left = false;
    const start = () => {
      if (!left) readerWorker();
    };
    const timer = setTimeout(start, 3000);
    void trackerWorker().ready.then(() => {
      clearTimeout(timer);
      start();
    });
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [canScan]);

  if (!id || project === null) {
    return (
      <main class="screen" data-testid="scan-missing">
        <TopBar title="Scan pieces" />
        <Callout kind="bad" role="alert" icon={<Icon name="alert-triangle" size={20} />}>
          This puzzle is not on this iPhone (it may have been deleted).
        </Callout>
        <button type="button" class="btn btn-filled btn-block" onClick={() => go('home')}>
          Back to my puzzles
        </button>
      </main>
    );
  }
  if (project === undefined) return <main class="screen">Loading…</main>;
  const free = project.tracking !== 'markers';
  if (!free && !project.markerMap) {
    return (
      <main class="screen" data-testid="scan-needs-setup">
        <TopBar title="Scan pieces" back={{ label: project.name, route: 'puzzle', arg: project.id }} />
        <p>First lay out the markers and photograph the empty table (set-up step 5).</p>
        <button type="button" class="btn btn-filled btn-block" onClick={() => go('new', project.id)}>
          Continue set-up
        </button>
      </main>
    );
  }
  const map = project.markerMap;
  const coinType = coinById(project.coin);
  const pitchMm = project.piecePitch ? Math.sqrt(project.piecePitch.wMm * project.piecePitch.hMm) : DEFAULT_PITCH_MM;

  const onPhoto = async (blob: Blob, meta: CaptureMeta) => {
    // M9 part 5 result: this photo's number. Cancel (or leaving the screen) moves `run` on, and from then on
    // nothing of this photo is shown or saved: every step below checks `gone()` after each wait.
    const mine = ++run.current;
    const gone = () => run.current !== mine;
    reading.current = true;
    setBusy(kind === 'overview' ? 'Finding pieces…' : 'Reading the close-up…');
    setResult(null);
    setSheetOpen(false);
    // The frozen photo: the camera picture at the shutter (taken just now), else the chosen photo itself.
    const shot = shutterFrame.current && performance.now() - shutterFrame.current.at < 30_000 ? shutterFrame.current : null;
    shutterFrame.current = null;
    let frozen: Frozen | null = shot ? { canvas: shot.canvas } : null;
    if (!frozen) {
      // A chosen photo: a small copy (about 1,200 px) for the frozen picture; decoding the 12 MP photo at full size
      // next to the reader's own copy cost about 48 MB more on the phone (review 2026-11-11). Without resizing, the photo itself.
      const small = await smallCopy(blob);
      if (small) frozen = { canvas: small };
      else {
        if (frozenUrl.current) URL.revokeObjectURL(frozenUrl.current);
        frozenUrl.current = URL.createObjectURL(blob);
        frozen = { url: frozenUrl.current };
      }
    }
    const started = performance.now();
    setWait((w) => ({ stage: 'read', since: w?.since ?? started, frozen }));
    const stage = (s: WaitStage) => setWait((w) => (w ? { ...w, stage: s } : w));
    const snapId = newId();
    const coinLines: string[] = [];
    let scaleChanged: { k: number; coin: CoinType } | null = null;
    const zoom = meta.zoom >= 1.5 ? 2 : 1;
    // This photo's outlines can be shown ("See photo").
    let photo = false;
    let outlinesOf: ((shown: ShownPiece[], imgToTable: Mat3 | null) => PhotoOutline[]) | null = null;
    try {
      const reader = readerWorker();
      const info = await reader.ready;
      if (gone()) return;
      if (!info?.ok) throw new Error(info?.error ?? 'The photo helper could not start');
      const pitch = project.piecePitch;
      const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Reading the photo took too long; please try again')), SCAN_TIMEOUT_MS));
      let r: Unified;
      // Read once here and used again for the merge below while no piece row was written meanwhile.
      let first: PieceList | null = null;
      if (free) {
        first = await readPieceList(project.id);
        if (gone()) return;
        const catalog = first.rows
          .filter((p) => p.status === 'table' || p.status === 'pending')
          .map((p) => ({
            id: p.id,
            table: p.table,
            areaMm2: p.areaMm2,
            sizeMm: p.sizeMm,
            colour: p.colour,
            status: p.status,
            // A piece that isn't found may just have been missed: the scan looks whether its spot is empty.
            outlineMm: p.outlineMm,
            flags: { clump: p.flags.clump },
          }));
        stage('find');
        const f = await Promise.race([
          reader.api.scanFree(blob, {
            catalog,
            pitchMm,
            zoom,
            kind,
            table: null,
            // Looked for in every photo once a coin is chosen, so it is never taken for a piece (it was
            // only looked for until it had measured the scale: later scans added it as a piece, M5 part 3).
            findCoin: Boolean(coinType),
            pieceCount: project.pieceCount || undefined,
            grid: project.grid ? { cols: project.grid.cols, rows: project.grid.rows } : null,
            // Opened by "Photograph the puzzle so far": up to a quarter of its pieces may be missing.
            ofPuzzle: routeSub.value === 'picture',
            // The newest photo of this batch of the same kind at the same zoom: start detection at its
            // scale (M8 part 3). Not a close-up's for an overview or the other way round: they are taken
            // from different heights, and a wrong start can spoil the photo (review 2026-11-10).
            scaleHint: (() => {
              const last = snaps.filter((s) => s.kind === kind && s.imgToTable && Math.abs(s.zoom - zoom) < 0.5).sort((a, b) => b.ts - a.ts)[0];
              return last ? { pxPerMm: pxPerMmOf(last.imgToTable!, last.width, last.height), maxSide: Math.max(last.width, last.height) } : null;
            })(),
          }),
          timeout,
        ]);
        if (gone()) {
          logInfo('scan', `A cancelled ${kind} photo's result arrived (${f.pieces.length} pieces): ignored, nothing saved`);
          return;
        }
        logInfo(
          'scan',
          `${kind} photo (no markers): ${f.pieces.length} pieces, ${f.registered ? `placed by ${f.inliers} pieces (±${f.rmsMm.toFixed(1)} mm)` : f.isNewFrame ? 'first photo' : 'not placed'} in ${Math.round(f.ms)} ms`,
          { timings: f.timings, confidence: f.confidence },
        );
        // The outlines on the photo: as found, and again below once its pieces are on the list.
        outlinesOf = (shown, imgToTable) => [
          ...f.regionsPreview.map((g) => ({ points: g.points, flag: g.kind })),
          ...shownOutlines(shown, f.outlinesPreview, imgToTable && { imgToTable, scale: f.previewSize.width / f.width }),
        ];
        const outlines = f.finished ? finishedOutlines(f.finished) : outlinesOf(shownPieces(f.pieces), null);
        setLastPhoto((old) => {
          if (old) URL.revokeObjectURL(old.url);
          return { url: URL.createObjectURL(f.preview), size: f.previewSize, outlines };
        });
        photo = true;
        if (f.finished) {
          // A finished puzzle: report the count and any gaps; nothing goes into the catalog.
          logInfo(
            'scan',
            `Finished puzzle: ${f.finished.cols} × ${f.finished.rows} (${f.finished.colsExact.toFixed(2)} × ${f.finished.rowsExact.toFixed(2)}), ${f.finished.gaps.length} gaps, seams ${f.finished.seamStrength.toFixed(2)}`,
          );
          setAutoPaused(true);
          let next = project;
          const extra: string[] = [];
          try {
            // A count that doesn't match the puzzle's grid is not trusted: nothing is saved or marked
            // from it (review 2026-11-10: a puzzle part done, read as finished 18 × 55, would have
            // replaced the saved empty spots). The note says to check the grid.
            if (!gridMatches(project.grid, f.finished)) {
              logInfo('scan', `Finished-puzzle count ${f.finished.cols} × ${f.finished.rows} doesn't match the grid: nothing saved`);
            } else {
              stage('save');
              // The puzzle finished since the last photo of it (M7 part 4): the pieces the app had for
              // its empty spots went in.
              // M10 fix: not from a photo with pieces lying on the puzzle (spots under them can't be seen).
              if (puzzleComplete(f.finished) && project.openSpots && spotsComplete(f.finished)) {
                const r = await markFromFinishedPhoto(project.id);
                if (r.filled) {
                  logInfo('scan', `Finished puzzle photo: ${r.filled} spots filled since the last one; ${r.ids.length} pieces marked as in the puzzle`);
                  extra.push(
                    `All ${r.filled} empty ${r.filled === 1 ? 'spot is' : 'spots are'} filled now. ${r.ids.length} of the pieces the app had for them ${r.ids.length === 1 ? 'is' : 'are'} counted as in the puzzle (Undo: "✓ in the puzzle" on the puzzle page).`,
                  );
                }
              }
              next = await saveOpenSpots(project, f.finished);
              setProject(next);
            }
          } catch (err) {
            logError('scan', 'The empty spots could not be saved', err);
          }
          report(finishedResult(f.finished, next, extra));
          return;
        }
        if (f.isNewFrame && f.pieces.filter((p) => !p.flags.cut).length < 5) {
          setAutoPaused(true);
          report(fewResult(photo));
          return;
        }
        // Without markers, blur is judged against the earlier good photos of the same kind, and
        // tilt from the phone's sensor at the moment of the photo.
        const seen = sharpSeen.current[kind] ?? [];
        const med = seen.length ? seen.slice().sort((a, b) => a - b)[Math.floor(seen.length / 2)]! : null;
        const extra: string[] = [];
        if (med !== null && f.sharpness < 0.35 * med) extra.push('Blurred: hold the phone still');
        const maxTilt = kind === 'detail' ? FREE_RULES.detail.maxTiltDeg : FREE_RULES.overview.maxTiltDeg;
        if (meta.sensorTiltDeg !== null && meta.sensorTiltDeg > maxTilt + 2) extra.push('Tilted: hold the phone flat');
        if (extra.length) f.reasons = [...extra, ...f.reasons];
        else sharpSeen.current[kind] = [...seen, f.sharpness].slice(-10);
        if (!f.registered && !f.isNewFrame) {
          setAutoPaused(true);
          // Keep the last photo that couldn't be placed (one, overwritten), for reports and checking.
          void db()
            .blobs.put({
              id: projectBlobId(project.id, 'last-unplaced'),
              ts: Date.now(),
              kind: 'snap-unplaced',
              blob,
              meta: { kind, zoom, pitchMm, pieces: f.pieces.length },
            })
            .catch(() => {});
          report(unmatchedResult(photo));
          return;
        }
        // The coin: the true size. The catalog so far (and this photo) are rescaled from the
        // typical-piece estimate to real millimetres.
        if (coinType && kind === 'overview' && project.scaleSource !== 'coin') {
          if (f.coin) {
            const k = coinType.diameterMm / f.coin.diameterCatalogMm;
            if (k < 0.6 || k > 1.6) {
              coinLines.push(
                `The coin measured ${Math.round(f.coin.diameterCatalogMm)} mm against ${coinType.diameterMm} mm for a ${coinType.label}: is it the right coin? Sizes stay estimates (≈).`,
              );
            } else {
              // Applied only once the photo is accepted (below), so a rejected photo changes nothing.
              scaleChanged = { k, coin: coinType };
              coinLines.push(
                settings.testerMode.value
                  ? `Coin found ✓ Sizes are now measured (the estimate was ${Math.abs(Math.round((k - 1) * 100))} % ${k > 1 ? 'small' : 'big'}).`
                  : 'Coin found ✓ Sizes are now measured.',
              );
            }
          } else {
            coinLines.push(`No ${coinType.label} coin found in this photo: sizes stay estimates (≈). Put it flat on the table, away from the pieces.`);
          }
        }
        r = {
          pieces: f.pieces,
          thumbs: f.thumbs,
          patches: f.patches,
          imgToTable: f.imgToCatalog,
          gone: f.gone,
          pxPerMm: f.pxPerMm,
          reasons: f.reasons,
          width: f.width,
          height: f.height,
          quality: {
            ok: f.reasons.length === 0,
            reasons: f.reasons,
            sharpness: f.sharpness,
            clippedShare: f.clippedShare,
            glareShare: 0,
            tiltDeg: null,
            heightMm: null,
            markersSeen: 0,
          },
        };
      } else {
        stage('find');
        const m = await Promise.race([
          reader.api.scanPhoto(blob, {
            map: map!,
            table: project.tableModel,
            zoom,
            kind,
            pieceAreaMm2: pitch ? pitch.wMm * pitch.hMm * 1.05 : undefined,
          }),
          timeout,
        ]);
        if (gone()) return;
        logInfo('scan', `${kind} photo: ${m.pieces.length} pieces in ${Math.round(m.ms)} ms`, { quality: m.quality, timings: m.timings, decodeMs: m.decodeMs });
        if (!m.imgToTable || !m.pxPerMm) {
          report(noMarkerResult(photo));
          return;
        }
        r = {
          pieces: m.pieces,
          thumbs: m.thumbs,
          imgToTable: m.imgToTable,
          pxPerMm: m.pxPerMm,
          reasons: m.quality.reasons,
          width: m.width,
          height: m.height,
          quality: m.quality,
        };
      }
      if (!r.imgToTable || !r.pxPerMm) {
        report(nothingResult(photo));
        return;
      }
      // Blurred or tilted close-ups would give wrong shapes: don't use them.
      const blocking = r.reasons.filter((q) => /Blurred|Tilted/.test(q));
      if (blocking.length) {
        setAutoPaused(true);
        report(blockedResult(blocking, photo));
        return;
      }
      // From here on this photo is saved: it can no longer be cancelled (nothing is half-saved).
      if (gone()) return;
      stage('save');
      if (scaleChanged) {
        const k = scaleChanged.k;
        const scaled = { pieces: r.pieces, imgToCatalog: r.imgToTable, pxPerMm: r.pxPerMm };
        scaleFoundPieces(scaled, k);
        r = { ...r, imgToTable: scaled.imgToCatalog, pxPerMm: scaled.pxPerMm };
        await rescaleCatalog(project.id, k);
        setFrameSize((fs) => fs && { ...fs, pxPerMm: fs.pxPerMm / k });
      }
      if (!r.pxPerMm) return;
      if (kind === 'detail') setFrameSize({ width: r.width, height: r.height, pxPerMm: r.pxPerMm });
      const now = Date.now();
      // The same rows as above unless something wrote piece rows since (e.g. the coin rescale).
      const list = await currentPieceList(first, project.id);
      const existing = list.rows;
      const plan = planMerge(
        existing,
        r.pieces.map((p, i) => {
          const pt = r.patches?.[i];
          return {
            ...p,
            thumb: r.thumbs[i] ?? null,
            patch: pt
              ? {
                  blob: new Blob([pt.rgba as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }),
                  flats: pt.flats,
                  sure: pt.sure,
                  sides: pt.sides,
                  sideConf: pt.sideConf,
                  light: pt.light ?? null,
                  fp: pt.fp ?? null,
                  rim: pt.rim ?? null,
                }
              : null,
          };
        }),
        {
          projectId: project.id,
          snapId,
          pxPerMm: r.pxPerMm,
          now,
          newId,
          thumbId: (pid) => projectBlobId(project.id, `thumb-${pid}`),
          patchId: (pid) => projectBlobId(project.id, `patch-${pid}`),
          // The photo's view on the table, to notice pieces that were moved or taken away.
          view: (
            [
              [0, 0],
              [r.width - 1, 0],
              [r.width - 1, r.height - 1],
              [0, r.height - 1],
            ] as Vec2[]
          ).map((c) => applyH(r.imgToTable!, c)),
          gone: r.gone,
        },
      );
      const snap: SnapRow = {
        id: snapId,
        projectId: project.id,
        kind,
        ts: now,
        width: r.width,
        height: r.height,
        zoom,
        imgToTable: r.imgToTable,
        quality: r.quality,
        blobId: null,
        pieceIds: [...plan.added, ...plan.updates.filter((p) => p.status === 'table' || p.status === 'pending')].map((p) => p.id),
      };
      // The full photo is kept for the latest KEEP_FULL_PHOTOS scans (they travel in backups, so the
      // owner can send real scans for checking); older ones are dropped to save space.
      const fullId = projectBlobId(project.id, `scan-${snapId}`);
      snap.blobId = fullId;
      // One transaction: if iOS closes the app half-way, nothing of this photo is half-saved.
      await db().transaction('rw', db().blobs, db().pieces, db().snaps, async () => {
        await db().blobs.bulkPut(
          plan.thumbs.map((t) => ({
            id: t.id,
            ts: now,
            kind: 'thumb',
            blob: t.blob,
          })),
        );
        await db().blobs.bulkPut(plan.patches.map((t) => ({ id: t.id, ts: now, kind: 'patch', blob: t.blob })));
        await db().blobs.put({
          id: fullId,
          ts: now,
          kind: 'snap',
          blob,
          meta: { kind },
        });
        // Without the pieces to check that this photo settled (merged into the known piece, M5 part 3) and the touching ones it told apart.
        await writeMerge(list, plan);
        await db().snaps.put(snap);
      });
      await pruneFullPhotos(project.id);
      // What the transaction above left, taken from the plan when it was the only piece write since
      // the rows were read (otherwise read back).
      const all = await piecesAfterMerge(list, plan);
      const measured = measurePitch(all.filter((p) => p.status === 'table'));
      // Marker-free: a piece's found top face is ~79 % of its cell (REAL_PIECE_AREA_SHARE), so the
      // cell pitch is the face size ÷ √0.79. (Marker puzzles keep the face-size meaning they use.)
      const toCell = free ? 1 / Math.sqrt(REAL_PIECE_AREA_SHARE) : 1;
      const pitch2 = measured ? { ...measured, wMm: measured.wMm * toCell, hMm: measured.hMm * toCell } : null;
      const next = await updateProject(project.id, { ...(pitch2 ? { piecePitch: pitch2 } : {}), ...(scaleChanged ? { scaleSource: 'coin' as const } : {}) });
      setProject(next);
      setPieces(all);
      if (scaleChanged) setSnaps(snapsOfBatch(next, await db().snaps.where('projectId').equals(project.id).toArray()));
      else setSnaps((s) => [...s, snap]);
      if (plan.moved || plan.missing) logInfo('scan', `Moved pieces recognised: ${plan.moved}; no longer at their spot: ${plan.missing}`);
      // M10 part 6: what the photo shows, now that its pieces are on the list: on the card, and as its outlines ("See photo").
      const shown = shownPieces(r.pieces, plan.spots, new Map(all.map((p) => [p.id, p])));
      const outlines = outlinesOf?.(shown, r.imgToTable);
      if (outlines) setLastPhoto((old) => old && { ...old, outlines });
      const counts = shownCounts(shown);
      // M10 fix: new pieces counted the same way (review 2026-11-11: "Found about 68" beside "51 new, 17 seen before" on a first photo).
      const addedHeld = piecesHeld(plan.added);
      // M10 part 5: without the pieces that known groups of touching ones stood for until now: spread apart, they have rows of their own.
      const addedNew = Math.max(0, addedHeld.total - plan.ungrouped);
      // A close-up's pieces are the rows it changed: touching ones count here too, or it would have more new pieces than pieces.
      const readHeld = piecesHeld([...plan.updates.filter((p) => p.status !== 'missing'), ...plan.added]);
      report(
        piecesResult({
          kind,
          ...counts,
          ...(kind === 'detail' ? { count: readHeld.total, about: readHeld.extra > 0 } : {}),
          added: addedNew,
          addedAbout: addedNew > 0 && addedHeld.extra > 0,
          back: plan.back,
          moved: plan.moved,
          pending: plan.pending,
          missing: plan.missing,
          reasons: r.reasons,
          coinLines,
          quick: settings.scanMode.value === 'quick',
          photo,
        }),
      );
      setAutoPaused(false);
      // Full scan mode: close-ups next. Quick: stay on overviews (M5 part 4).
      if (kind === 'overview' && settings.scanMode.value === 'full') {
        kindChosen.current = true;
        setKind('detail');
      }
    } catch (err) {
      if (gone()) return;
      logError('scan', 'Scan photo failed', err);
      report(errorResult(errorWords(err), photo));
      if (/too long/.test(String((err as Error)?.message))) restartReader();
    } finally {
      if (!gone()) {
        setBusy(null);
        endWait();
      }
    }
  };

  /** Cancel (after 10 s): stop waiting for this photo. Its result is ignored when it arrives; the photo helper keeps going. */
  const cancelWait = () => {
    run.current++;
    logInfo('scan', 'Photo cancelled while it was read: its result will be ignored');
    setBusy(null);
    endWait();
    // No photo takes itself right away (it would likely be as slow): the next one waits for a tap.
    setAutoPaused(true);
  };

  const onTable = pieces.filter((p) => p.status === 'table' || p.status === 'pending');
  const covered = coverage ? Math.round(coverage.share() * 100) : 0;
  // Camera refused or paused: no map or "Aim at…" (nothing to aim with), so the panel stays short.
  const cameraOff = cameraState.value === 'error' || cameraState.value === 'paused';
  // Paused: TableCamera shows "Resume camera" in the middle of the screen; with a note it moves up under
  // the top bar and the panel keeps below it (styles.css .scan-panel.camera-paused, 2026-11-10: the note
  // covered it). Refused: "Start camera" is in the problem box at the top. (M9 part 5: both are one card in the
  // middle row now, between the top bar and the dock; the class stays for the result note.)
  const paused = cameraState.value === 'paused';
  // M9 part 5 camera: the chrome laid out like the iPhone Camera app (design plan §3.5, §4 item 5).
  const closeUps = snaps.filter((s) => s.kind === 'detail').length;
  const allCloseUps = kind === 'detail' && !target && covered >= 98;
  const pickMode = (k: CaptureKind) => {
    kindChosen.current = true;
    setAutoPaused(false);
    setKind(k);
  };
  const modes = (
    <div class="cam-modes-row" role="group" aria-label="Kind of photo">
      <button type="button" class="cam-mode" aria-pressed={kind === 'overview'} data-testid="mode-overview" onClick={() => pickMode('overview')}>
        Whole table
      </button>
      <button type="button" class="cam-mode" aria-pressed={kind === 'detail'} data-testid="mode-detail" onClick={() => pickMode('detail')}>
        Close-ups
      </button>
    </div>
  );
  // The last photo, as in the Camera app: a 50 px thumbnail that opens it.
  const dockLeft = lastPhoto ? (
    <button type="button" class="cam-thumb" data-testid="show-photo" aria-label="See the last photo" onClick={() => setShowPhoto(true)}>
      <img src={lastPhoto.url} alt="" />
    </button>
  ) : null;
  // Photos (decision 15): a real button that opens the photo picker through the hidden file input.
  const dockRight = free ? (
    <>
      <button
        type="button"
        class="cam-photos"
        data-testid="pick-photo"
        aria-label="Choose a photo from Photos"
        onClick={() => {
          setAutoPaused(true);
          pickInput.current?.click();
        }}
      >
        <Icon name="image" size={26} />
      </button>
      <input
        ref={pickInput}
        type="file"
        accept="image/*"
        data-testid="pick-photo-input"
        hidden
        onClick={() => setAutoPaused(true)}
        onChange={(e) => {
          const input = e.currentTarget as HTMLInputElement;
          const file = input.files?.[0];
          input.value = '';
          // A photo from the library goes through exactly the same reading as a camera photo
          // (as a whole-table photo or a 2× close-up, whichever is selected).
          if (file) {
            // A chosen photo shows itself while it is read, never a camera frame left from a photo that failed (review 2026-11-11).
            shutterFrame.current = null;
            void onPhoto(file, { zoom: kind === 'detail' ? 2 : 1, fix: null, auto: false, sensorTiltDeg: null });
          }
        }}
      />
    </>
  ) : null;
  // No camera, nothing to aim with: the map is left out. Tapped, it opens large.
  const mapShown = free && !cameraOff && coverage && onTable.length > 0;
  const above = (
    <>
      {mapShown && (
        <button type="button" class="cam-map" data-testid="coverage-map-open" aria-label="Map of your pieces (tap to enlarge)" onClick={() => setMapOpen(true)}>
          <CoverageMap pieces={onTable} coverage={coverage} target={kind === 'detail' ? target : null} view={viewMm} />
        </button>
      )}
      <p class="scan-counts" data-testid="scan-counts">
        {/* M10 split: touching pieces counted as the pieces they hold. */}
        <span data-testid="scan-count">{aboutPieces(piecesHeld(onTable).total, piecesHeld(onTable).extra)} found</span>
        <span aria-hidden="true"> · </span>
        <span data-testid="scan-coverage">
          {plural(closeUps, 'close-up')}
          {settings.testerMode.value && closeUps > 0 && coverage ? ` (${covered}%)` : ''}
        </span>
        {allCloseUps && (
          <span class="scan-counts-done">
            {' '}
            <Icon name="check" size={16} class="inline-icon" />
            all done
          </span>
        )}
      </p>
    </>
  );
  const gear = (
    <IconButton label="Coin and help" class="btn-cam" testId="camera-settings" onClick={() => setGearOpen(true)}>
      <Icon name="settings" />
    </IconButton>
  );

  return (
    // M9 part 6 help: the screen's main landmark and its heading (the shell moves VoiceOver to it).
    <main class="scan-screen">
      <h1 class="sr-only">{routeSub.value === 'picture' ? 'Photograph the puzzle so far' : 'Scan pieces'}</h1>
      <TableCamera
        mode={kind}
        map={map}
        target={target}
        busy={busy}
        // M9 part 5: no photo takes itself while the result sheet, the photo viewer, the gear's sheet or the big map is open.
        autoCapture={!autoPaused && !sheetOpen && !showPhoto && !gearOpen && !mapOpen && (kind === 'overview' || target !== null)}
        pieces={free ? undefined : onTable}
        free={free ? { pitchMm } : null}
        onPhoto={(b, m) => void onPhoto(b, m)}
        // M9 part 4 picture: opened from the Picture tab's "Photograph the puzzle so far" (#/scan/<id>/picture), it returns there.
        onClose={() => go('puzzle', project.id, routeSub.value === 'picture' ? 'picture' : null)}
        topExtra={gear}
        modes={modes}
        dockLeft={dockLeft}
        dockRight={dockRight}
        above={above}
      >
        {/* auto-off: no photo takes itself (after a finished puzzle or a photo that couldn't be used). M9 part 5 result:
            the result is a sheet now (below), so the panel is empty (styles.css hides the row then). */}
        <div class={`scan-panel${paused ? ' camera-paused' : ''}${autoPaused ? ' auto-off' : ''}`} data-testid="scan-panel" />
      </TableCamera>
      {/* M9 part 5 camera: coin and help behind the gear; no photo takes itself while it is open. */}
      <Sheet open={gearOpen} onClose={() => setGearOpen(false)} title="Coin and help" testId="camera-settings-sheet">
        {free && (
          <section class="scan-help-section">
            <h3>Coin for true size</h3>
            {project.scaleSource === 'coin' ? (
              <p data-testid="coin-measured">
                <Icon name="check" size={18} class="inline-icon" /> Sizes are measured with your {coinType?.label ?? ''} coin.
              </p>
            ) : (
              <>
                <p>Put a coin flat on the table, away from the pieces, in a Whole table photo: the app then measures true sizes.</p>
                <label class="scan-coin">
                  <span>Coin</span>
                  <select
                    data-testid="coin-select"
                    value={project.coin ?? ''}
                    onChange={(e) => {
                      const v = (e.currentTarget as HTMLSelectElement).value || null;
                      void updateProject(project.id, { coin: v }).then(setProject);
                    }}
                  >
                    <option value="">None</option>
                    {MK_COINS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label} ({c.diameterMm} mm)
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </section>
        )}
        <section class="scan-help-section" data-testid="scan-help">
          <h3>How to scan</h3>
          <ol>
            <li>Spread the pieces out on the table, picture side up, not touching.</li>
            <li>Hold the phone flat over them. The ring around the button fills while you hold still, then the photo takes itself.</li>
            <li>Start with a Whole table photo, then take Close-ups. The map shows what is done (green) and where to aim next (dashed box).</li>
            <li>Tap the big button for a photo at any time, or choose one from Photos with the button on the right.</li>
          </ol>
        </section>
      </Sheet>
      <Sheet open={mapOpen} onClose={() => setMapOpen(false)} title="Map of your pieces" testId="coverage-map-sheet">
        <div class="cam-map-big">
          <CoverageMap pieces={onTable} coverage={coverage} target={kind === 'detail' ? target : null} view={viewMm} testId="coverage-map-big" />
        </div>
        <p class="scan-map-legend">
          Dots: your pieces. Green: a close-up has them.{kind === 'detail' && target ? ' Dashed box: aim the next close-up there.' : ''}
        </p>
      </Sheet>
      {/* M9 part 5 result: the shutter's flash, the wait for the photo, its result and the photo viewer. */}
      {flash > 0 && <ShutterFlash key={flash} onEnd={() => setFlash(0)} />}
      {wait && (
        <ScanWait
          stage={wait.stage}
          since={wait.since}
          frozen={wait.frozen}
          onCancel={wait.stage !== 'save' && reading.current ? cancelWait : null}
          // The wait covers the camera's top bar: its own Back, as the camera's (leaving ignores the photo's result).
          onBack={() => go('puzzle', project.id, routeSub.value === 'picture' ? 'picture' : null)}
        />
      )}
      <ResultSheet
        result={result}
        open={sheetOpen && !showPhoto}
        onClose={() => setSheetOpen(false)}
        onSeeTable={result && (result.kind === 'found' || result.kind === 'closeup') ? () => go('puzzle', project.id, 'table') : null}
        onAnother={() => setSheetOpen(false)}
        onSeePhoto={result?.photo && lastPhoto ? () => setShowPhoto('sheet') : null}
      />
      {showPhoto && lastPhoto && (
        <PhotoResult
          url={lastPhoto.url}
          size={lastPhoto.size}
          outlines={lastPhoto.outlines}
          // Opened from the result sheet: Done goes back to it; Retake goes back to the camera.
          onClose={() => setShowPhoto(false)}
          onRetake={() => {
            setShowPhoto(false);
            setSheetOpen(false);
          }}
        />
      )}
    </main>
  );
}

/**
 * Keeps the empty spots of a nearly finished puzzle (with its picture straightened small): the
 * leftover pieces are then placed only there. A photo with no gaps clears them.
 */
export async function saveOpenSpots(project: Project, fin: FinishedCheck): Promise<Project> {
  // M10 fix: with pieces lying on the puzzle its gaps are not all of them (spotsComplete): nothing is saved.
  if (!spotsComplete(fin)) return project;
  const id = projectBlobId(project.id, 'open-spots');
  if (fin.gaps.length && fin.thumb) {
    await putBlob(id, 'open-spots', fin.thumb);
    return updateProject(project.id, {
      openSpots: { cols: fin.cols, rows: fin.rows, gaps: fin.gaps, gapSides: fin.gapSides, gapRims: fin.gapRims, thumbBlobId: id, ts: Date.now() },
      finishedAt: null,
    });
  }
  if (puzzleComplete(fin)) {
    // Complete: no empty spots left (M7 part 4: the progress page counts every piece as in).
    const next = await updateProject(project.id, { openSpots: null, finishedAt: Date.now() });
    if (project.openSpots) await deleteBlob(id);
    return next;
  }
  return project;
}

// M10 fix (review 2026-11-11).
/**
 * Pieces lying on the puzzle (FinishedCheck.onPuzzle) beyond which its gaps are not taken as all its
 * empty spots: the spots under and around them can't be seen. Saved as complete, they would count
 * every other spot as filled and match the leftover pieces only to them: on the owner's IMG_9244 (14
 * pieces on it) 36 of the 197 holes lie under loose pieces. IMG_9280 and IMG_9281 (no piece on them)
 * save their 21 spots as before.
 */
export const OPEN_SPOTS_MAX_ON_PUZZLE = 2;

/** No loose pieces hide the puzzle's empty spots: few lie on it, and none in its holes. */
const nothingOnIt = (fin: Pick<FinishedCheck, 'onPuzzle' | 'inHoles'>): boolean => !fin.inHoles && (fin.onPuzzle ?? 0) <= OPEN_SPOTS_MAX_ON_PUZZLE;

/** So many spots may be empty, too, that the gaps found can't stand for all (M10 part 11: a whole sky in the table's colour). */
const tooUnsure = ({ gaps = [], unsure = 0 }: Partial<Pick<FinishedCheck, 'gaps' | 'unsure'>>): boolean => unsure > Math.max(UNSURE_FEW, gaps.length / 2);
export const UNSURE_FEW = 3;

/** The gaps read from this photo can stand for all the puzzle's empty spots. */
export function spotsComplete(fin: Pick<FinishedCheck, 'onPuzzle' | 'inHoles'> & Partial<Pick<FinishedCheck, 'gaps' | 'unsure'>>): boolean {
  return nothingOnIt(fin) && !tooUnsure(fin);
}

/** No empty spot, and none that could be one: a plain sky in the table's colour (FinishedCheck.unsure) can hide a missing piece. */
export function puzzleComplete(fin: Pick<FinishedCheck, 'gaps' | 'unsure'>): boolean {
  return !fin.gaps.length && !fin.unsure;
}

/** The finished-puzzle count is the puzzle's grid, either way round (true when no grid is set). */
export function gridMatches(g: Pick<Grid, 'cols' | 'rows'> | null | undefined, fin: Pick<FinishedCheck, 'cols' | 'rows'>): boolean {
  return !g || (g.cols === fin.cols && g.rows === fin.rows) || (g.cols === fin.rows && g.rows === fin.cols);
}

/**
 * The finished-puzzle check in plain words. What to do next (the saved empty spots, the loose pieces
 * beside the puzzle) comes right after the count, before the long list of gaps, so it is in view as the
 * result sheet opens, even on a small screen (review 2026-11-10; finishedResult).
 */
export function finishedLines(fin: FinishedCheck, project: Pick<Project, 'grid' | 'pieceCount' | 'box' | 'openSpots'>): string[] {
  const n = fin.cols * fin.rows;
  const gaps = fin.gaps.length;
  const lines = [`Finished puzzle: ${fin.cols} across × ${fin.rows} down = ${n.toLocaleString('en')} pieces, counted from the seams.`];
  const g = project.grid;
  const same = gridMatches(g, fin);
  if (g) {
    lines.push(
      same
        ? `That matches your puzzle (${g.cols} × ${g.rows}).`
        : `Your puzzle is set to ${g.cols} × ${g.rows}, so nothing was saved from this photo: check the grid, or take the photo again from straight above.`,
    );
  }
  // M10 fix: pieces lying on the puzzle hide some of its empty spots: nothing saved (saveOpenSpots).
  const complete = spotsComplete(fin);
  if (same && !nothingOnIt(fin)) {
    const on = fin.onPuzzle ?? 0;
    const what = on > OPEN_SPOTS_MAX_ON_PUZZLE ? `About ${on} loose pieces lie on the puzzle` : 'One or more loose pieces lie in the holes of the puzzle';
    lines.push(
      `${what}, so the empty spots under them can't be seen: the empty spots were not saved and your progress is unchanged. Take the loose pieces off the puzzle and take another photo.`,
    );
  }
  if (same && complete && gaps && project.openSpots && project.openSpots.gaps.length === gaps)
    lines.push(
      project.box
        ? `Saved: your leftover pieces will now be matched only to these ${gaps} empty spots, one piece per spot. Scan the leftover pieces (or open Pieces on the puzzle's page).`
        : `Saved these ${gaps} empty spots: add the box picture and your leftover pieces will be matched only to them.`,
    );
  // Loose pieces lying beside the puzzle are not added from this photo: say so (2026-11-10: they used
  // to be skipped without a word).
  const loose = fin.loose ?? 0;
  if (loose === 1) lines.push('1 loose piece lies next to the puzzle. It was not added: to add it, take a photo of it away from the puzzle.');
  else if (loose > 1)
    lines.push(`About ${loose} loose pieces lie next to the puzzle. They were not added: to add them, take a photo of them away from the puzzle.`);
  const unsure = fin.unsure ?? 0;
  if (unsure)
    lines.push(
      `${unsure === 1 ? '1 spot has' : `${unsure} spots have`} almost the colour of your table, like a plain sky: the app can't tell if a piece is missing there. Please look yourself${unsureShown(fin).length ? ` (dashed yellow ${unsure === 1 ? 'square' : 'squares'} on the last photo)` : ''}.${same && gaps && nothingOnIt(fin) && !complete ? ' As there are so many, the empty spots were not saved and your progress is unchanged.' : ''}`,
    );
  // (Not when its count isn't the puzzle's: then a row or more of it wasn't seen.)
  if (!gaps && same) lines.push(unsure ? 'No other gaps found.' : 'No gaps found: every spot has a piece.');
  if (gaps) {
    const list = fin.gaps
      .slice(0, 6)
      .map(([c, r]) => `column ${c + 1}, row ${r + 1}`)
      .join('; ');
    lines.push(
      `${gaps === 1 ? '1 possible gap' : `${gaps} possible gaps`} (red squares on the last photo; counted from the top left): ${list}${gaps > 6 ? '; …' : ''}.`,
    );
  }
  lines.push('This photo is not added to your pieces.');
  return lines;
}

/** Up to so many spots that the app can't tell are marked on the photo; of a whole sky in the table's colour none is. */
export const UNSURE_SHOWN = 60;
const unsureShown = ({ unsurePreview: at = [] }: Pick<FinishedCheck, 'unsurePreview'>) => (at.length > UNSURE_SHOWN ? [] : at);

/** The puzzle's frame, a red square on each gap, and a dashed one where the app can't tell, for the photo result. */
export function finishedOutlines(fin: FinishedCheck): PhotoOutline[] {
  const c = fin.cornersPreview;
  const side = Math.min(Math.hypot(c[1]![0] - c[0]![0], c[1]![1] - c[0]![1]) / fin.cols, Math.hypot(c[3]![0] - c[0]![0], c[3]![1] - c[0]![1]) / fin.rows);
  const h = side * 0.45;
  const square = ([x, y]: [number, number]) => [x - h, y - h, x + h, y - h, x + h, y + h, x - h, y + h];
  return [
    { points: c.flat(), flag: 'finished' },
    ...unsureShown(fin).map((q) => ({ points: square(q), flag: 'maybe' as const })),
    ...fin.gapsPreview.map((q) => ({ points: square(q), flag: 'gap' as const })),
  ];
}

/**
 * The finished-puzzle result (M9 part 5): the count as the title, then finishedLines' lines in their order
 * (what to do next first: the saved empty spots and the loose pieces, then the gaps).
 */
export function finishedResult(fin: FinishedCheck, project: Pick<Project, 'grid' | 'pieceCount' | 'box' | 'openSpots'>, extra: string[] = []): ScanResult {
  const [count, ...rest] = finishedLines(fin, project);
  const tone = (l: string): ResultTone =>
    /^That matches|^Saved|^No gaps found|^All \d+ empty/.test(l)
      ? 'good'
      : /^Your puzzle is set to|possible gap|loose piece|colour of your table/.test(l)
        ? 'warn'
        : 'info';
  return {
    kind: 'finished',
    ok: gridMatches(project.grid, fin),
    title: `Finished puzzle: ${fin.cols} × ${fin.rows}`,
    sub: count!.replace(/^Finished puzzle: /, ''),
    items: [...rest, ...extra].map((text) => ({ tone: tone(text), text })),
    photo: true,
  };
}

/** The camera picture right now (at most 1280 px across), as the frozen photo while the photo is read; null without one. */
function grabFrame(): HTMLCanvasElement | null {
  const v = document.querySelector<HTMLVideoElement>('.table-camera video');
  if (!v || !v.videoWidth || !v.videoHeight) return null;
  try {
    const k = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * k);
    c.height = Math.round(v.videoHeight * k);
    c.className = 'scan-wait-photo';
    c.getContext('2d')?.drawImage(v, 0, 0, c.width, c.height);
    return c;
  } catch {
    return null;
  }
}
