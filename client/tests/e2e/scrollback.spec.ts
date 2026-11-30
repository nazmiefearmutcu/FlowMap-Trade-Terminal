import type { LooseProbe } from './probe';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';
import type { Renderer } from '../../src/gl/renderer';
import type { useFlowMapStore } from '../../src/state/store';

/**
 * Deep scroll-back: LRU full-res residency + HistoryRequest
 * backfill + WebGL context-loss recovery, end-to-end against the REAL server.
 *
 * The page opens with `?scrollback=1&budget=512`: a SMALL full-res residency
 * budget (512 columns) so the live sim (driven fast by the webServer's
 * FLOWMAP_DT_CRYPTO_NS override) overruns it in seconds. Once the ring has
 * wrapped, older columns are no longer resident full-res but ARE still on the
 * server. The spec then:
 *
 *   (A) pans LEFT into that evicted history and asserts a `HistoryRequest` fires,
 *       the backfilled columns become resident at their true absolute col_seq,
 *       the resident window stays within budget, and OLDER DATA RENDERS
 *       (thermal pixels appear in a viewport that is entirely below the old
 *       resident window);
 *   (B) zooms time out to the full budget, pans farther back and verifies the
 *       entire older viewport loads without evicting its visible right edge;
 *   (C) pans forward again and reloads the evicted recent history;
 *   (C) forces a WebGL context loss (WEBGL_lose_context) and asserts the
 *       renderer recreates its GL objects and renders again, with no permanent
 *       GL error.
 *
 * The perf gate is unaffected: the per-frame "ensure visible populated"
 * check is O(1) (visible-left vs resident-oldest), not O(history).
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const ARTIFACT_DIR = join(__dirname, '__artifacts__');

const BUDGET = 512;
/** Wait until the live edge is this far past the budget so there is a deep,
 *  fully-evicted history to scroll back into. */
const OVERRUN_TARGET = BUDGET * 2 + 128; // ~1152 cols → ~29 s at 40 cols/s
/** Longest time the live edge may stand still before the wait gives up. */
const OVERRUN_STALL_MS = 60_000;
/** Overall bound on the overrun wait, far above the unloaded ~30 s. */
const OVERRUN_DEADLINE_MS = 300_000;
const OVERRUN_SLICE_MS = 20_000;
const THERMAL_LUMA = 25;
const MIN_THERMAL_PIXELS = 150;
// Full-ring history follows progress, like the overrun wait: on software-rendered CI a
// healthy 512-column load can take longer than any fixed allowance (on 2026-11-29 it was
// 501 of 512 columns at 147 s, still loading), so the wait fails only when the load stops
// changing for FULL_RING_HISTORY_STALL_MS or the overall deadline passes. This does not
// change the outer test deadline or any rendering/performance gate.
const FULL_RING_HISTORY_SLICE_MS = 20_000;
const FULL_RING_HISTORY_STALL_MS = 60_000;
const FULL_RING_HISTORY_DEADLINE_MS = 300_000;
const HISTORY_OBSERVATION_INTERVAL_MS = 10_000;
const HISTORY_OBSERVATIONS_PER_SLICE = 4; // Reserve the last observation for success.
const FAILURE_DIAGNOSTIC_TIMEOUT_MS = 1_500;

interface HistoryObservation {
  stage: 'B' | 'C';
  start: number;
  end: number;
  startedAt: number;
  nextObservationAt: number;
  observations: number;
  intervalMs: number;
  maxObservations: number;
  failureSnapshot: boolean;
}

/** Runs inside the existing predicate; scalar sampling adds no polling loop. */
function observeFullRingHistory(observation: HistoryObservation) {
  const live = (window as unknown as { __flowmapLive?: {
    renderer: Renderer;
    store: typeof useFlowMapStore;
  } }).__flowmapLive;
  const r = live?.renderer;
  const range = observation.failureSnapshot ? r?.residentRange() : r!.residentRange();
  const { start, end } = observation;
  const complete = range && range.oldest <= start && range.newest >= end && r!.validFromSeq <= start && !r!.historyStats()?.inFlight;
  const now = Date.now();
  if (observation.failureSnapshot || complete ||
      (now >= observation.nextObservationAt && observation.observations < observation.maxObservations - 1)) {
    const view = r?.viewSnapshot;
    const history = r?.historyStats();
    const state = live?.store.getState();
    const snapshot = {
      stage: observation.stage,
      event: observation.failureSnapshot ? 'failure-state' : complete ? 'pass' : observation.observations === 0 ? 'start' : 'progress',
      elapsedMs: now - observation.startedAt,
      requestedStart: start, requestedEnd: end,
      viewColOffset: view?.colOffset ?? null, viewColScale: view?.colScale ?? null,
      viewRowOffset: view?.rowOffset ?? null, viewRowScale: view?.rowScale ?? null,
      following: r?.following ?? null, wantedFollowTime: r?.wantedFollowTime ?? null,
      priceFollow: r?.priceFollow ?? null, budget: r?.residentBudgetCols ?? null,
      residentOldest: range?.oldest ?? null, residentNewest: range?.newest ?? null,
      residentCount: range?.count ?? null, validFrom: r?.validFromSeq ?? null,
      newestSourceSeq: r?.newestColSeq ?? null,
      requestCount: history?.requestCount ?? null, inFlight: history?.inFlight ?? null,
      historyError: history?.error?.slice(0, 512) ?? null,
      connectionStatus: state?.status ?? null, sessionId: state?.sessionId?.slice(0, 128) ?? null,
      gridEpoch: state?.gridEpoch ?? null, sessionRevision: state?.sessionRevision ?? null,
      serverRetainedBounds: 'unavailable',
    };
    if (observation.failureSnapshot) return snapshot;
    if (observation.observations < observation.maxObservations) {
      console.info(`FLOWMAP_HISTORY_WAIT ${observation.stage} ${JSON.stringify(snapshot)}`);
      observation.observations++;
      observation.nextObservationAt = now + observation.intervalMs;
    }
  }
  return complete;
}

async function waitForFullRingHistory(page: Page, stage: 'B' | 'C', target: { start: number; end: number }): Promise<void> {
  const observation: HistoryObservation = {
    stage, ...target, startedAt: Date.now(), nextObservationAt: 0, observations: 0,
    intervalMs: HISTORY_OBSERVATION_INTERVAL_MS, maxObservations: HISTORY_OBSERVATIONS_PER_SLICE,
    failureSnapshot: false,
  };
  const prefix = `FLOWMAP_HISTORY_WAIT ${stage} `;
  const forwardObservation = (message: ConsoleMessage) => {
    if (message.type() === 'info' && message.text().startsWith(prefix)) console.log(message.text());
  };
  // What the load has done so far: any change is progress (the ring may evict while it fills).
  const loadState = () => page.evaluate(({ start, end }) => {
    const r = (window as unknown as { __flowmapLive?: LooseProbe }).__flowmapLive?.renderer;
    const range = r?.residentRange() ?? null;
    const covered = range && r ? Math.max(0, Math.min(range.newest, end) - Math.max(range.oldest, r.validFromSeq, start) + 1) : 0;
    return `${covered}:${r?.validFromSeq ?? ''}:${r?.historyStats().requestCount ?? ''}`;
  }, target);
  page.on('console', forwardObservation);
  console.log(prefix + JSON.stringify({ event: 'wait-start', ...target, elapsedMs: 0, state: 'awaiting page observation' }));
  try {
    let state = '';
    let changedAt = observation.startedAt;
    for (let slice = 0; ; slice++) {
      const met = await page
        .waitForFunction(observeFullRingHistory, { ...observation, observations: slice === 0 ? 0 : 1 }, {
          timeout: FULL_RING_HISTORY_SLICE_MS,
        })
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof Error && error.name === 'TimeoutError') return false;
            throw error;
          },
        );
      if (met) return;
      const now = await loadState();
      if (now !== state) {
        state = now;
        changedAt = Date.now();
      }
      if (Date.now() - changedAt > FULL_RING_HISTORY_STALL_MS) {
        throw new Error(`stage ${stage}: history load unchanged (${state}) for ${FULL_RING_HISTORY_STALL_MS} ms`);
      }
      if (Date.now() - observation.startedAt > FULL_RING_HISTORY_DEADLINE_MS) {
        throw new Error(`stage ${stage}: history load (${state}) incomplete after ${FULL_RING_HISTORY_DEADLINE_MS} ms`);
      }
    }
  } catch (error) {
    // Persist the original error before asking a potentially stalled page for state.
    console.error(prefix + JSON.stringify({ event: 'fail', ...target, elapsedMs: Date.now() - observation.startedAt }), error);
    let diagnosticTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapshot = await Promise.race([
        page.evaluate(observeFullRingHistory, { ...observation, failureSnapshot: true }),
        new Promise<never>((_, reject) => {
          diagnosticTimer = setTimeout(() => reject(new Error('page diagnostics unavailable after 1500ms')), FAILURE_DIAGNOSTIC_TIMEOUT_MS);
        }),
      ]);
      console.log(prefix + JSON.stringify(snapshot));
    } catch (diagnosticError) {
      console.log(prefix + JSON.stringify({ event: 'failure-state-unavailable', reason: String(diagnosticError).slice(0, 512) }));
    } finally {
      clearTimeout(diagnosticTimer);
    }
    throw error;
  } finally {
    page.off('console', forwardObservation);
  }
}

interface CanvasStats {
  thermal: number;
  checksum: number;
}

/**
 * Waits until the live edge is `overrun` columns past the residency budget and the
 * window is settled. Each slice is a condition wait. Between slices the newest
 * column is read, and the wait fails only when that column has not advanced for
 * OVERRUN_STALL_MS or the overall deadline passes.
 */
async function waitForLiveOverrun(page: Page, overrun: number): Promise<void> {
  const settled = ({ target, budget }: { target: number; budget: number }) => {
    const live = (window as unknown as { __flowmapLive?: LooseProbe }).__flowmapLive;
    if (!live || !live.renderer) return false;
    const r = live.renderer;
    const range = r.residentRange();
    return (
      live.store.getState().status === 'live' &&
      range !== null &&
      range.count === r.residentBudgetCols &&
      !r.historyStats().inFlight &&
      r.newestColSeq > target &&
      r.residentBudgetCols === budget
    );
  };
  const newestColumn = () =>
    page.evaluate(() => {
      const live = (window as unknown as { __flowmapLive?: LooseProbe }).__flowmapLive;
      return live?.renderer ? live.renderer.newestColSeq : -1;
    });
  const started = Date.now();
  let newest = -1;
  let newestMovedAt = started;
  for (;;) {
    const met = await page
      .waitForFunction(settled, { target: overrun, budget: BUDGET }, { timeout: OVERRUN_SLICE_MS })
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof Error && error.name === 'TimeoutError') return false;
          throw error;
        },
      );
    if (met) return;
    const now = await newestColumn();
    if (now > newest) {
      newest = now;
      newestMovedAt = Date.now();
    }
    if (Date.now() - newestMovedAt > OVERRUN_STALL_MS) {
      throw new Error(`live edge stalled at column ${newest} for ${OVERRUN_STALL_MS} ms (target ${overrun})`);
    }
    if (Date.now() - started > OVERRUN_DEADLINE_MS) {
      throw new Error(`live edge reached column ${newest} of ${overrun} within ${OVERRUN_DEADLINE_MS} ms`);
    }
  }
}

test('deep scroll-back: LRU residency + history backfill + context-loss recovery', async ({
  page,
}) => {
  // The overrun wait may use up to OVERRUN_DEADLINE_MS on a loaded runner; the
  // remaining steps need the rest of this allowance.
  test.setTimeout(600_000);

  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  await page.goto(`/?scrollback=1&budget=${BUDGET}`);

  // Wait for live wiring AND for the live edge to overrun the budget by a wide
  // margin (so there is a large evicted history below the resident window). The
  // sim is paced by the wall clock, so under CPU load the target column arrives
  // late. The wait therefore follows progress: each slice waits on the condition,
  // and the test fails only when the newest column stops advancing, not after a
  // fixed number of seconds.
  await waitForLiveOverrun(page, OVERRUN_TARGET);

  const readStats = (): Promise<CanvasStats> =>
    page.evaluate((lumaThreshold) => {
      const c = document.querySelector('canvas#gl') as HTMLCanvasElement;
      const off = document.createElement('canvas');
      off.width = c.width;
      off.height = c.height;
      const ctx = off.getContext('2d')!;
      ctx.drawImage(c, 0, 0);
      const d = ctx.getImageData(0, 0, off.width, off.height).data;
      let thermal = 0;
      let checksum = 0;
      for (let i = 0; i < d.length; i += 4) {
        const luma = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (luma > lumaThreshold) thermal++;
        checksum = (checksum + ((i % 1009) + 1) * (d[i] + d[i + 1] + d[i + 2])) >>> 0;
      }
      return { thermal, checksum };
    }, THERMAL_LUMA);

  // --- Baseline: a full ring follows live without further history requests. --
  // A warm SIM-DEMO session may need one startup page before its ring fills; on CI's
  // software GL that page alone took over 60 s on 2026-11-29.
  await page.waitForFunction(() => !(window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive
    .renderer.historyStats().inFlight, undefined, { timeout: 120_000 });
  const baseline = await page.evaluate(() => {
    const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
    return {
      budget: r.residentBudgetCols,
      range: r.residentRange(),
      newest: r.newestColSeq,
      history: r.historyStats(),
      following: r.following,
    };
  });
  expect(baseline.budget).toBe(BUDGET);
  expect(baseline.range.count, 'resident window within budget').toBeLessThanOrEqual(BUDGET);
  expect(baseline.range.oldest, 'older columns must have been evicted').toBeGreaterThan(0);
  expect(baseline.following, 'baseline follows the live edge').toBe(true);
  expect(baseline.history.inFlight, 'startup history has finished').toBe(false);
  await page.waitForFunction(newest => window.__flowmapLive!.renderer.newestColSeq >= newest + 32,
    baseline.newest, { timeout: 30_000 });
  const following = await page.evaluate(() => {
    const r = window.__flowmapLive!.renderer;
    return { following: r.following, history: r.historyStats() };
  });
  expect(following.following).toBe(true);
  expect(following.history.inFlight).toBe(false);
  expect(following.history.requestCount, 'no backfill while a full ring follows live').toBe(baseline.history.requestCount);

  // --- (A) Pan LEFT into the evicted history → backfill must fire. ------------
  const panInfo = await page.evaluate(() => {
    const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
    const oldest = r.residentRange().oldest;
    // Zoom time in so a mid-history window fits comfortably below `oldest`.
    let guard = 0;
    while (r.viewSnapshot.colScale > oldest * 0.4 && guard++ < 30) r.zoomTimeForTest(0.6);
    const view = r.viewSnapshot;
    const span = view.colScale;
    // Target the middle of the evicted region (> 0 and < oldest, full viewport
    // below the old resident window).
    const targetCenter = Math.max(Math.ceil(span), Math.floor(oldest * 0.5));
    const currentCenter = view.colOffset + span / 2;
    r.panColumnsForTest(targetCenter - currentCenter);
    return { oldest, span, targetCenter, level: r.currentMipLevel };
  });
  // A resolvable (level < 2) view of a region below the old resident window.
  expect(panInfo.level, 'panned view must be full-res resolvable (level < 2)').toBeLessThan(2);
  expect(panInfo.targetCenter).toBeLessThan(panInfo.oldest);

  // Wait for the backfill: a request fired AND the target column is now resident.
  await page.waitForFunction(
    ({ target, requests }) => {
      const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
      const h = r.historyStats();
      return h.requestCount > requests && r.isResidentFullRes(target);
    },
    { target: panInfo.targetCenter, requests: baseline.history.requestCount },
    { timeout: 90_000 },
  );

  const afterBackfill = await page.evaluate((target) => {
    const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
    return {
      history: r.historyStats(),
      range: r.residentRange(),
      targetResident: r.isResidentFullRes(target),
      newest: r.newestColSeq,
    };
  }, panInfo.targetCenter);

  // A HistoryRequest fired and the backfilled column landed at its true col_seq.
  expect(afterBackfill.history.requestCount, 'HistoryRequest must fire on scroll-back').toBeGreaterThan(baseline.history.requestCount);
  expect(afterBackfill.targetResident, 'backfilled column resident full-res').toBe(true);
  // The resident window slid backward but stayed within the full-res budget.
  expect(afterBackfill.range.count, 'residency stays within budget').toBeLessThanOrEqual(BUDGET);
  expect(
    afterBackfill.range.oldest,
    'window slid back below the original oldest',
  ).toBeLessThan(baseline.range.oldest);

  // Older data actually renders: the viewport (entirely below the old resident
  // window) now shows thermal liquidity, not a blank canvas.
  const olderStats = await readStats();
  expect(
    olderStats.thermal,
    `older data must render after backfill (thermal px ${olderStats.thermal})`,
  ).toBeGreaterThan(MIN_THERMAL_PIXELS);

  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const shot = await page.locator('canvas#gl').screenshot();
  writeFileSync(join(ARTIFACT_DIR, 'scrollback.png'), shot);

  // --- (B) A full-budget older viewport must still reload its depth. ---------
  const reqBeforeZoom = afterBackfill.history.requestCount;
  const zoomState = await page.evaluate(() => {
    const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
    const start = 64;
    const budget = r.residentBudgetCols;
    const v = r.viewSnapshot;
    r.setViewForTest(start, budget, v.rowOffset, v.rowScale);
    return { start, end: start + budget - 1, span: r.viewSnapshot.colScale, budget };
  });
  expect(zoomState.span, 'time-zoomed out to the whole ring').toBeGreaterThanOrEqual(
    zoomState.budget,
  );
  await waitForFullRingHistory(page, 'B', zoomState);
  const reqAfterZoom = await page.evaluate(
    () => (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.historyStats().requestCount,
  );
  expect(
    reqAfterZoom,
    'the full-budget older viewport loads real depth',
  ).toBeGreaterThan(reqBeforeZoom);
  expect((await readStats()).thermal).toBeGreaterThan(MIN_THERMAL_PIXELS);

  // --- (C) Manual forward pan reloads the recent region evicted by (B). -----
  const forward = await page.evaluate(budget => {
    const r = window.__flowmapLive!.renderer;
    const end = r.newestColSeq - 64;
    const start = end - budget + 1;
    const v = r.viewSnapshot;
    r.setViewForTest(start, budget, v.rowOffset, v.rowScale);
    return { start, end };
  }, BUDGET);
  await waitForFullRingHistory(page, 'C', forward);
  expect((await readStats()).thermal).toBeGreaterThan(MIN_THERMAL_PIXELS);

  // --- (D) WebGL context loss → recover and render again. ---------------------
  const restoredBefore = await page.evaluate(
    () => (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.contextRestoredCount,
  );
  const lost = await page.evaluate(
    () => (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.loseContextForTest(),
  );
  expect(lost, 'WEBGL_lose_context extension available under SwiftShader').toBe(true);

  await page.waitForFunction(
    () => (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.contextLostCount > 0,
    undefined,
    { timeout: 10_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.restoreContextForTest(),
  );
  await page.waitForFunction(
    (before) =>
      (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer.contextRestoredCount >
      before,
    restoredBefore,
    { timeout: 15_000 },
  );

  // After restore the ring is empty; the live feed (still flowing) re-populates
  // it. Wait for thermal pixels to return — proof the renderer recovered.
  await page.waitForFunction(
    (min) => {
      const c = document.querySelector('canvas#gl') as HTMLCanvasElement;
      const off = document.createElement('canvas');
      off.width = c.width;
      off.height = c.height;
      const ctx = off.getContext('2d')!;
      ctx.drawImage(c, 0, 0);
      const d = ctx.getImageData(0, 0, off.width, off.height).data;
      let thermal = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] > 25) thermal++;
      }
      return thermal > min;
    },
    MIN_THERMAL_PIXELS,
    { timeout: 20_000 },
  );

  const recovered = await page.evaluate(() => {
    const r = (window as unknown as { __flowmapLive: LooseProbe }).__flowmapLive.renderer;
    return { restored: r.contextRestoredCount, drawCount: r.drawCount };
  });
  expect(recovered.restored, 'context was restored').toBeGreaterThan(restoredBefore);
  expect(recovered.drawCount, 'renderer drew frames after restore').toBeGreaterThan(0);

  // --- Clean run: no console/page errors, no permanent GL error. --------------
  expect(consoleErrors, `console/page errors: ${consoleErrors.join(' | ')}`).toEqual([]);
});
