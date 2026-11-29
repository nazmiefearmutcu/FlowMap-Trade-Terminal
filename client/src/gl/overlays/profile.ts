/**
 * Volume (liquidity) profile overlay. Toggleable; OFF by
 * default (settings drawer).
 *
 * A volume-by-price histogram drawn as horizontal bars on the RIGHT side,
 * accumulated over the VISIBLE column window from the exact per-column density
 * (bid+ask resting size) in the CPU column cache — the same exact values the
 * crosshair reads, never GPU/mip texels. The point-of-control (POC, the max row)
 * is highlighted and labeled. Because it sums only the visible columns × visible
 * rows, cost is O(visible), never O(history).
 *
 * This is a resting-liquidity-by-price profile (from the L2 density grid), which
 * allows as the profile source ("from BarColumn vol OR from column density");
 * it is the exact, row-aligned choice and reads honestly as book volume-at-price.
 */

import type { OverlayFrame } from './frame';
import { OVERLAY } from './palette';
import { withAlpha } from './priceLine';
import { visibleColRange } from './coords';
import { quoteDecimals } from './axisTicks';
import { priceToRow, rowToPrice, type PriceScale } from '../priceScale';
import { ViewWorker } from '../viewWorker';
import type { ViewColumn } from '../viewWorkerEngine';
import { systemClock, type GlClock } from '../clock';
import { t } from '../../i18n';
import { formatPrice } from '../../i18n/format';

/** A moving view keeps its last profile; a new window is requested after this quiet period. */
const PROFILE_SETTLE_MS = 150;
/** Worker failures retried for one window of one data version before the profile stays failed until the view or the data changes. */
const PROFILE_MAX_RETRIES = 3;
/** First retry delay after a worker failure; doubles per failure up to the cap. */
const PROFILE_RETRY_BASE_MS = 2000;
const PROFILE_RETRY_MAX_MS = 30_000;
const PROFILE_SIDE_ALPHA = 0.36;
const PROFILE_POC_ALPHA = 0.85;
const PROFILE_POC_LINE_ALPHA = 0.25;

/** The window a worker run covers, captured when the run starts. */
interface ProfileRun {
  colLo: number;
  colHi: number;
  rowLo: number;
  rowHi: number;
  scale: PriceScale;
  key: string;
  version: number;
}

function sameGeometry(a: PriceScale, b: PriceScale): boolean {
  if (a.kind !== b.kind || a.rows !== b.rows) return false;
  if (a.kind === 'linear' && b.kind === 'linear') return a.p0 === b.p0 && a.step === b.step;
  if (a.kind === 'hybrid' && b.kind === 'hybrid') return a.dnRows === b.dnRows && a.coreRows === b.coreRows &&
    a.coreP0 === b.coreP0 && a.coreStep === b.coreStep && a.loPrice === b.loPrice && a.hiPrice === b.hiPrice;
  return false;
}

export interface ProfileResult {
  /** Summed density per row over `[rowLo, rowHi]` (index 0 = rowLo). */
  bins: Float64Array;
  rowLo: number;
  /** Max bin value (the POC height). */
  max: number;
  /** Absolute row of the POC (max), or -1 when empty. */
  pocRow: number;
  /**
   * True when columns/rows were sampled or source geometry was redistributed;
   * the POC must then disclose its approximate resolution. `rowStride > 1` is a
   * one-sample-per-mip-block SUBSAMPLE of the visible volume rather than the
   * exact per-row sums. The POC readout must be marked approximate in that
   * case (the block-sum winner can differ from the sampled winner — see the
   * `accumulateProfile` doc). `stride === 1` is always exact and `sampled`
   * is false.
   */
  sampled: boolean;
}

/**
 * Sum exact column density into per-row bins over a column × row window. Pure —
 * `getArrays(col)` returns the column's `{bid, ask}` (or null for uncached).
 *
 * `out`, when supplied, receives the bins (zeroed first) instead of allocating a
 * fresh Float64Array per call — the per-frame profile pass reuses one scratch
 * buffer across dirty frames. It is RETURNED, so `Profile.last.bins` aliases the
 * live scratch by design: consumers read the result synchronously after the
 * draw that produced it (see {@link Profile.debug} consumers).
 *
 * `rowWidth`, when supplied, gives each row's PRICE width and switches the bins
 * to density-per-unit-price. That is not cosmetic: this is a histogram, and on a
 * non-uniform price grid the bins have unequal widths — a log-wing row can cover
 * hundreds of times the price range of a core row, so on raw sums the wings win
 * the point-of-control contest on bucket width alone. The POC is rendered as
 * both a highlight and a printed price, so that would be a confidently wrong
 * quantitative claim. Omit it (the linear grid) and the raw sums are kept
 * bit-for-bit, so uniform-grid bar lengths and the POC row are unchanged.
 *
 * `rowStride` (the row bound), when > 1, scans only every `stride`-th
 * row — aligned to absolute grid rows (the first multiple of `stride` at or
 * above `rowLo`). Callers pass the ACTIVE MIP BLOCK (4^level): at that level the
 * heatmap already sums each block into one displayed cell, so the sub-block
 * resolution is below what the display can show. The scanned work is then
 * bounded by the mip level's own footprint (level 0 can only be selected while
 * fewer than ~4 rows per device pixel are on screen), collapsing the old
 * O(cols × grid-rows) pass to O(cols × 4 × viewport-pixels). `rowStride = 1`
 * (the default) reproduces the legacy full scan bit-for-bit.
 *
 * **Honesty contract for stride > 1.** The bins are a SUBSAMPLE, not
 * block sums: each sampled row contributes only its own density, while the
 * heatmap cell behind it is the SUM of its 4^L-row block. Consequently the
 * sampled `pocRow`/`max` can disagree with the true block-sum POC (e.g. four
 * quiet rows summing above one sampled loud row). The result therefore carries
 * `sampled: true` and the overlay labels the POC readout "≈POC"; a precise POC
 * claim is only made in the exact `stride === 1` pass. Bars keep the sampled
 * relative shape (they are never presented as exact totals).
 */
interface ProfileSplitMeta {
  bidBins: Float64Array | null;
  hasAsk: boolean;
}

function accumulateProfileCore(
  colLo: number,
  colHi: number,
  rowLo: number,
  rowHi: number,
  getArrays: (col: number) => { bid: Float32Array; ask: Float32Array | null } | null,
  rowWidth?: (row: number) => number,
  out?: Float64Array,
  rowStride = 1,
  projection?: { target: PriceScale; source: (col: number) => PriceScale | null },
  bidOut?: Float64Array,
): { result: ProfileResult; split: ProfileSplitMeta } {
  const nRows = Math.max(0, rowHi - rowLo + 1);
  const bins = out !== undefined && out.length >= nRows ? out.fill(0, 0, nRows) : new Float64Array(nRows);
  const bidBins = bidOut !== undefined
    ? (bidOut.length >= nRows ? bidOut.fill(0, 0, nRows) : new Float64Array(nRows))
    : null;
  const stride = Math.max(1, Math.floor(rowStride));
  let reprojected = false;
  let hasAsk = false;
  for (let c = colLo; c <= colHi; c++) {
    const a = getArrays(c);
    if (a === null) continue;
    const { bid, ask } = a;
    if (ask !== null) hasAsk = true;
    if (projection) {
      const source = projection.source(c);
      if (source === null) continue; // Unknown geometry cannot be assigned a price.
      const target = projection.target;
      if (!sameGeometry(source, target)) {
        reprojected = true;
        // Native depth is binned at the nearest row in every epoch.
        const sourceShift = 0.5;
        const targetShift = 0.5;
        const priceLo = rowToPrice(target, rowLo - targetShift);
        const priceHi = rowToPrice(target, rowHi + 1 - targetShift);
        const rawSrcLo = priceToRow(source, priceLo);
        const rawSrcHi = priceToRow(source, priceHi);
        const sourceLo = Number.isFinite(rawSrcLo) ? Math.max(0, Math.floor(rawSrcLo + sourceShift)) : 0;
        const sourceHi = Number.isFinite(rawSrcHi) ? Math.min(bid.length - 1, Math.floor(rawSrcHi + sourceShift)) : bid.length - 1;
        for (let r = sourceLo; r <= sourceHi; r++) {
          const bidQ = bid[r];
          const askQ = ask !== null ? ask[r] : 0;
          const quantity = bidQ + askQ;
          if (!(quantity > 0)) continue;
          const low = rowToPrice(source, r - sourceShift);
          const high = rowToPrice(source, r + 1 - sourceShift);
          const width = high - low;
          if (!(width > 0) || !Number.isFinite(width)) continue;
          const rawFirst = priceToRow(target, low);
          const rawLast = priceToRow(target, high);
          const first = Number.isFinite(rawFirst) ? Math.max(rowLo, Math.floor(rawFirst + targetShift)) : rowLo;
          const last = Number.isFinite(rawLast) ? Math.min(rowHi, Math.floor(rawLast + targetShift)) : rowHi;
          for (let t = first; t <= last; t++) {
            const overlap = Math.min(high, rowToPrice(target, t + 1 - targetShift)) - Math.max(low, rowToPrice(target, t - targetShift));
            if (overlap > 0) {
              const frac = overlap / width;
              bins[t - rowLo] += quantity * frac;
              if (bidBins !== null) bidBins[t - rowLo] += bidQ * frac;
            }
          }
        }
        continue;
      }
    }
    const hi = Math.min(rowHi, bid.length - 1);
    const lo = Math.max(rowLo, 0);
    // Absolute-row alignment: absolute rows that are multiples of `stride` are
    // exactly the mip block starts (block L covers [k·4^L, (k+1)·4^L)).
    const first = lo + ((stride - (lo % stride)) % stride);
    for (let r = first; r <= hi; r += stride) {
      const bv = bid[r];
      const av = ask !== null ? ask[r] : 0;
      bins[r - rowLo] += bv + av;
      if (bidBins !== null) bidBins[r - rowLo] += bv;
    }
  }
  if (rowWidth !== undefined) {
    for (let i = 0; i < nRows; i++) {
      const w = rowWidth(rowLo + i);
      const valid = w > 0 && Number.isFinite(w);
      bins[i] = valid ? bins[i] / w : 0;
      if (bidBins !== null) bidBins[i] = valid ? bidBins[i] / w : 0;
    }
  }
  let max = 0;
  let pocRow = -1;
  for (let i = 0; i < nRows; i++) {
    if (bins[i] > max) {
      max = bins[i];
      pocRow = rowLo + i;
    }
  }
  return {
    result: { bins: bins.subarray(0, nRows), rowLo, max, pocRow, sampled: stride > 1 || reprojected },
    split: { bidBins: bidBins ? bidBins.subarray(0, nRows) : null, hasAsk },
  };
}

export function accumulateProfile(
  colLo: number,
  colHi: number,
  rowLo: number,
  rowHi: number,
  getArrays: (col: number) => { bid: Float32Array; ask: Float32Array | null } | null,
  rowWidth?: (row: number) => number,
  out?: Float64Array,
  rowStride = 1,
  projection?: { target: PriceScale; source: (col: number) => PriceScale | null },
): ProfileResult {
  return accumulateProfileCore(colLo, colHi, rowLo, rowHi, getArrays, rowWidth, out, rowStride, projection).result;
}

export interface ProfileOptions {
  /** Max bar length as a fraction of viewport width (default 0.22). */
  widthFrac?: number;
  /** Column threshold for moving the full calculation off the render thread. */
  maxCols?: number;
}

const DEFAULTS: Required<ProfileOptions> = { widthFrac: 0.22, maxCols: 1024 };

export class Profile {
  private opts: Required<ProfileOptions>;
  /** Last computed result (for tests / readouts). Its `bins` is the live
   *  scratch when the draw supplied one — read synchronously after a draw. */
  last: ProfileResult | null = null;
  /** Per-frame bin accumulator, reused across dirty frames (no per-frame alloc). */
  private scratch: Float64Array = new Float64Array(0);
  private worker: ViewWorker | null = null;
  /** The window the screen should show (the latest view). */
  private viewKey = '';
  /** The window and frame version the shown worker result was computed for. */
  private completedKey = '';
  private completedVersion = -1;
  private workerResult: ProfileResult | null = null;
  private generation = 0;
  /** Worker failures since the last success, view change or data change (bounded retry). */
  private failures = 0;
  /** The data version the retry budget was last counted against. */
  private budgetVersion = -1;
  /** Earliest clock time at which a run may start (settle period or retry backoff). */
  private notBefore = 0;
  /** Pending re-draw that starts a deferred run without new input. */
  private wakeAt = Infinity;
  private wakeTimer: unknown = null;
  /** Key and result of the last synchronous (within-budget) accumulation. */
  private syncKey = '';
  private syncResult: ProfileResult | null = null;
  /** The in-thread window last seen, when it was first seen, and the window the sum was taken for. */
  private syncViewKey = '';
  private syncViewAt = 0;
  private syncComputedView = '';
  /** Two-sided bid accumulator reused on synchronous frames. */
  private bidScratch: Float64Array = new Float64Array(0);
  private syncBidBins: Float64Array | null = null;
  private syncHasAsk = false;
  private readonly bidColor: [number, number, number, number] = [0, 0, 0, PROFILE_SIDE_ALPHA];
  private readonly askColor: [number, number, number, number] = [0, 0, 0, PROFILE_SIDE_ALPHA];
  private readonly pocColor: [number, number, number, number] = [0, 0, 0, PROFILE_POC_ALPHA];
  /** The data version the worker branch last saw, and when its last run started. */
  private seenVersion = -1;
  private lastRunAt = 0;
  calculationState: 'idle' | 'pending' | 'ready' | 'failed' = 'idle';
  private readonly clock: GlClock;

  constructor(opts: ProfileOptions = {}, clock: GlClock = systemClock) {
    this.opts = { ...DEFAULTS, ...opts };
    this.clock = clock;
  }

  draw(frame: OverlayFrame): void {
    const { gm, solid, text } = frame;
    if (gm.price === null) return;
    const range = visibleColRange(gm.view, frame.resident);
    if (range === null) return;
    // Bound the column sweep (wide zoom-out) so the sum stays O(visible).
    const colLo = range.lo;
    const colHi = range.hi;
    // Visible absolute row band from the view, clamped to the GRID on both ends.
    // The price camera can overscroll a full viewport past either edge (see
    // gl/camera.ts rowCenterBounds), and rows outside [0, rows) hold nothing —
    // without the upper clamp the per-frame `new Float64Array(rowHi-rowLo+1)`
    // would be sized by how far the user has scrolled into empty background
    // rather than by what is actually on the grid.
    const scale = gm.price?.scale;
    const gridRows = scale?.rows ?? frame.columnArrays(colHi)?.bid.length ?? 0;
    if (gridRows <= 0) return;
    const centered = scale?.kind === 'hybrid';
    const shift = centered ? 0.5 : 0;
    const rowLo = Math.max(0, Math.floor(gm.view.rowOffset + shift));
    const rowHi = Math.min(gridRows - 1, Math.floor(gm.view.rowOffset + gm.view.rowScale + shift));
    if (rowHi < rowLo) return;

    // Unequal-width bins on a non-uniform grid must be normalized by price
    // width, or the wings win the POC on bucket width alone. Uniform grids pass
    // no width function and keep the raw sums exactly. The scratch buffer makes
    // the per-frame pass allocation-free (rows can only grow so much; the
    // helper regrows internally if the view gets taller).
    //
    // Every native row contributes. Frame-wide mip skipping loses wing buckets
    // whose physical price interval is still plainly visible on screen.
    let result: ProfileResult;
    if (scale && colHi - colLo + 1 > this.opts.maxCols) {
      const key = JSON.stringify([colLo, colHi, rowLo, rowHi, scale]);
      const now = this.clock.now();
      const viewMoved = key !== this.viewKey;
      if (viewMoved) {
        // The view moved. A run in flight keeps its own captured window and is left
        // to finish: disposing it on every pan threw the work away and restarted it
        // each frame, so a moving view never got a profile. The new window is asked
        // for once the view has been still for PROFILE_SETTLE_MS, and the last
        // result stays on screen meanwhile.
        this.viewKey = key;
        this.failures = 0;
        // Nothing is on screen yet: the first window starts at once. Only a
        // profile that is being held waits for the view to settle.
        this.notBefore = this.workerResult === null ? now : now + PROFILE_SETTLE_MS;
        if (this.notBefore > now) this.wake(frame.changed, this.notBefore);
      }
      const version = frame.dataVersion ?? 0;
      // New data is a new attempt: the retry budget covers one window of one data version.
      if (version !== this.budgetVersion) {
        this.budgetVersion = version;
        this.failures = 0;
      }
      // Data arriving under a still view is a throttle, not a debounce: at most one
      // run per settle period, so a live stream cannot restart the window copy on
      // every frame and starve the result.
      if (!viewMoved && version !== this.seenVersion && this.workerResult !== null) {
        this.notBefore = Math.max(this.notBefore, this.lastRunAt + PROFILE_SETTLE_MS);
      }
      this.seenVersion = version;
      const stale = this.completedKey !== key || this.completedVersion !== version;
      if (stale && this.failures <= PROFILE_MAX_RETRIES && !this.worker?.busy) {
        if (now < this.notBefore) this.wake(frame.changed, this.notBefore);
        else this.startRun(frame, { colLo, colHi, rowLo, rowHi, scale, key, version });
      }
      if (!this.workerResult) {
        this.last = null;
        // Localised through the active locale: the badge is redrawn on every frame.
        text.badge(gm.dims.cssW - 3, 18, this.calculationState === 'failed' ? t('gl.profileFailed') : t('gl.profilePending'), { align: 'right', color: OVERLAY.profile.css, size: 10 }); // size-budget: dense price tag
        return;
      }
      this.syncHasAsk = false;
      this.syncBidBins = null;
      result = {
        ...this.workerResult,
        sampled: this.workerResult.sampled || this.completedVersion !== version || this.completedKey !== key,
      };
    } else {
      // Within budget the sum runs on this thread. The result is reused while the
      // window, the frame version and the scale are unchanged: nothing
      // in those inputs moved, so a rescan would return the same bins. A view that
      // moved away from the summed window keeps the last sum until it has been still
      // for PROFILE_SETTLE_MS; without that hold a pan rescanned every visible column
      // on every dirty frame.
      const scaleKey = scale ? JSON.stringify(scale) : '';
      const viewKey = `${colLo}|${colHi}|${rowLo}|${rowHi}|${scaleKey}`;
      const version = frame.dataVersion ?? 0;
      const syncKey = `${viewKey}|${version}`;
      const now = this.clock.now();
      if (viewKey !== this.syncViewKey) {
        this.syncViewKey = viewKey;
        this.syncViewAt = now;
      }
      if (this.syncResult === null || syncKey !== this.syncKey) {
        const moving = this.syncResult !== null && viewKey !== this.syncComputedView;
        const due = moving ? this.syncViewAt + PROFILE_SETTLE_MS : now;
        if (now < due) {
          this.wake(frame.changed, due);
        } else {
          this.syncKey = syncKey;
          this.syncComputedView = viewKey;
          const out = accumulateProfileCore(
            colLo,
            colHi,
            rowLo,
            rowHi,
            frame.columnArrays,
            scale !== undefined && scale.kind !== 'linear' ? (row) => gm.stepAtRow(row) : undefined,
            this.scratch,
            1,
            scale && frame.columnScale ? { target: scale, source: frame.columnScale } : undefined,
            this.bidScratch,
          );
          // The scratch buffer is only ever the in-thread sum's; a worker result keeps its own bins.
          this.scratch = out.result.bins;
          this.syncResult = out.result;
          if (out.split.bidBins !== null) {
            this.bidScratch = out.split.bidBins;
            this.syncBidBins = out.split.bidBins;
          } else {
            this.syncBidBins = null;
          }
          this.syncHasAsk = out.split.hasAsk;
        }
      }
      // A null result is only possible before the first sum, which always runs above.
      const sync = this.syncResult;
      if (sync === null) return;
      result = sync;
    }
    this.last = result;
    if (result.max <= 0) return;

    const cssW = gm.dims.cssW;
    const maxLenClip = gm.pxToClipW(Math.max(24, cssW * this.opts.widthFrac));
    const rightEdge = 1; // clip right
    const bidGl = OVERLAY.bid.gl;
    const askGl = OVERLAY.ask.gl;
    const pocGl = OVERLAY.poc.gl;
    this.bidColor[0] = bidGl[0]; this.bidColor[1] = bidGl[1]; this.bidColor[2] = bidGl[2];
    this.askColor[0] = askGl[0]; this.askColor[1] = askGl[1]; this.askColor[2] = askGl[2];
    this.pocColor[0] = pocGl[0]; this.pocColor[1] = pocGl[1]; this.pocColor[2] = pocGl[2];
    const bidBins = this.syncHasAsk && this.syncBidBins !== null && this.syncBidBins.length >= result.bins.length
      ? this.syncBidBins : null;

    solid.begin();
    for (let i = 0; i < result.bins.length; i++) {
      const v = result.bins[i];
      if (v <= 0) continue;
      const row = result.rowLo + i;
      const y0 = gm.clipY(row - shift);
      const y1 = gm.clipY(row + 1 - shift);
      const len = (v / result.max) * maxLenClip;
      if (row === result.pocRow) {
        solid.addRect(rightEdge - len, y0, rightEdge, y1, this.pocColor);
        continue;
      }
      if (bidBins !== null) {
        const share = Math.max(0, Math.min(1, bidBins[i] / v));
        const bidLen = len * share;
        const askLen = len - bidLen;
        if (bidLen > 0) solid.addRect(rightEdge - bidLen, y0, rightEdge, y1, this.bidColor);
        if (askLen > 0) solid.addRect(rightEdge - len, y0, rightEdge - bidLen, y1, this.askColor);
      } else {
        solid.addRect(rightEdge - len, y0, rightEdge, y1, OVERLAY.profile.gl);
      }
    }
    solid.flush();

    // Physical redistribution from another epoch is approximate inside its
    // native buckets; disclose that precision with the "≈POC" label.
    if (result.pocRow >= 0) {
      const center = result.pocRow + 0.5 - shift;
      const price = gm.rowToPrice(result.pocRow);
      // The bucket can be much wider than the venue's actual quote increment.
      const decimals = quoteDecimals(gm.price.tick ?? gm.price.step);
      const y = gm.cssY(center);
      if (typeof text.dashedLine === 'function') {
        text.dashedLine(0, y, cssW, y, withAlpha(OVERLAY.poc.css, PROFILE_POC_LINE_ALPHA), [4, 6], 1);
      }
      const prefix = result.sampled ? t('overlay.profile.pocApprox') : t('overlay.profile.poc');
      text.badge(cssW - 3, y, `${prefix} ${formatPrice(price, decimals)}`, {
        align: 'right',
        color: OVERLAY.poc.css,
        size: 10, // size-budget: dense price tag
      });
    }
  }

  /**
   * Start the off-thread sum for one window. A worker that fails is disposed and
   * dropped; the next attempt gets a fresh one after a backoff.
   */
  private startRun(frame: OverlayFrame, run: ProfileRun): void {
    const { colLo, colHi, rowLo, rowHi, scale, key, version } = run;
    this.worker ??= new ViewWorker(this.clock);
    const worker = this.worker;
    const generation = this.generation;
    this.calculationState = 'pending';
    this.lastRunAt = this.clock.now();
    const read = frame.columnArrays, nativeScale = frame.columnScale, changed = frame.changed;
    // One record is reused for every window column: the worker copies each column
    // and the in-thread engine reads it before the generator resumes, so nothing
    // keeps a reference to it.
    const slot: ViewColumn = { bid: new Float32Array(0), ask: null, scale };
    const columns = function* () {
      for (let c = colLo; c <= colHi; c++) {
        const arrays = read(c);
        if (arrays === null) { yield null; continue; }
        slot.bid = arrays.bid;
        slot.ask = arrays.ask;
        slot.scale = nativeScale?.(c) ?? scale;
        yield slot;
      }
    };
    void worker.run({ kind: 'profile', rowLo, rowHi, target: scale, normalizeWidths: scale.kind !== 'linear' }, columns()).then(value => {
      if (generation !== this.generation) return;
      const bins = value.bins as Float64Array;
      let max = 0, pocRow = -1;
      for (let i = 0; i < bins.length; i++) if (bins[i] > max) { max = bins[i]; pocRow = rowLo + i; }
      this.workerResult = { bins, rowLo, max, pocRow, sampled: value.sampled || value.missing > 0 };
      this.completedKey = key; this.completedVersion = version; this.failures = 0;
      this.calculationState = 'ready'; changed?.();
    }).catch(() => {
      if (generation !== this.generation) return;
      // A failed worker rejects every later run, so it is dropped here.
      if (worker === this.worker) { worker.dispose(); this.worker = null; }
      this.failures += 1;
      this.calculationState = 'failed';
      this.notBefore = this.clock.now() + Math.min(PROFILE_RETRY_MAX_MS, PROFILE_RETRY_BASE_MS * 2 ** (this.failures - 1));
      this.wake(changed, this.notBefore);
      changed?.();
    });
  }

  /** Re-draw at `at` (clock time) so a deferred run starts without new input. */
  private wake(changed: (() => void) | undefined, at: number): void {
    if (changed === undefined || at >= this.wakeAt) return;
    if (this.wakeTimer !== null) this.clock.clearTimer(this.wakeTimer);
    this.wakeAt = at;
    this.wakeTimer = this.clock.setTimer(() => {
      this.wakeTimer = null;
      this.wakeAt = Infinity;
      changed();
    }, Math.max(0, at - this.clock.now()));
  }

  setOptions(opts: Partial<ProfileOptions>): void {
    this.opts = { ...this.opts, ...opts };
  }
  reset(): void {
    this.generation++;
    this.worker?.dispose();
    this.worker = null;
    if (this.wakeTimer !== null) this.clock.clearTimer(this.wakeTimer);
    this.wakeTimer = null;
    this.wakeAt = Infinity;
    this.workerResult = null;
    this.last = null;
    this.viewKey = '';
    this.completedKey = '';
    this.completedVersion = -1;
    this.failures = 0;
    this.notBefore = 0;
    this.seenVersion = -1;
    this.lastRunAt = 0;
    this.syncKey = '';
    this.syncResult = null;
    this.syncViewKey = '';
    this.syncViewAt = 0;
    this.syncComputedView = '';
    this.syncBidBins = null;
    this.syncHasAsk = false;
    this.bidScratch = new Float64Array(0);
    this.calculationState = 'idle';
    this.scratch = new Float64Array(0);
  }

  dispose(): void { this.reset(); }
}
