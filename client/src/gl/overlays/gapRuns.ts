/**
 * Gap-aware run splitter for time-indexed overlay series (PriceLine, VWAP).
 *
 * Historical backfills and multi-session recordings often contain hours- or
 * days-long recording gaps stitched through `TimeMap.slots`. Connecting two
 * columns across a multi-hour outage draws a misleading diagonal/vertical
 * cliff across empty space. Splitting into contiguous runs keeps each session
 * segment honest while leaving continuous uniform streams untouched.
 */

import type { GridMap } from './coords';

/** Minimum wall-time jump (5 minutes in ns) required to count as a session gap. */
const MIN_GAP_NS = 300_000_000_000n;
/** Multiplier over median inter-point step before a jump becomes a break. */
const GAP_CADENCE_MULT = 12n;

export interface ColPoint {
  readonly col: number;
}

/**
 * Split sorted ascending column points into contiguous runs whenever the
 * piecewise `TimeMap.slots` table records a true multi-minute outage. Uniform
 * affine streams (without `slots`) fast-path in O(1) without allocation.
 */
export function splitTimeGapRuns<T extends ColPoint>(pts: readonly T[], gm: GridMap): T[][] {
  if (pts.length < 2 || gm.time?.slots === undefined) return [pts as T[]];

  const times: Array<bigint | null> = new Array(pts.length);
  const deltas: bigint[] = [];
  for (let i = 0; i < pts.length; i++) {
    const t = gm.colToTsNs(pts[i].col);
    times[i] = t;
    if (i > 0) {
      const prev = times[i - 1];
      if (prev !== null && t !== null && t > prev) deltas.push(t - prev);
    }
  }
  if (deltas.length === 0) return [pts as T[]];

  deltas.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const median = deltas[deltas.length >> 1];
  const scaled = median * GAP_CADENCE_MULT;
  const threshold = scaled > MIN_GAP_NS ? scaled : MIN_GAP_NS;

  const runs: T[][] = [];
  let start = 0;
  for (let i = 1; i < pts.length; i++) {
    const prev = times[i - 1];
    const curr = times[i];
    if (prev !== null && curr !== null && curr - prev > threshold) {
      runs.push(pts.slice(start, i));
      start = i;
    }
  }
  if (runs.length === 0) return [pts as T[]];
  runs.push(pts.slice(start));
  return runs;
}
