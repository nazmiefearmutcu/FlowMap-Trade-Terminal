/**
 * Heatmap liquidity floor calculation combining the relative Tolerance slider
 * with an optional absolute base-asset minimum size filter (Liquidity Tracker).
 *
 * Keeps `gl/heatmap.ts` within its line ratchet and requires zero shader edits:
 * the fragment shader already clips normalized intensity `t = intensity / norm`
 * against `u_floor` and rescales surviving density by `u_floorScale` before the
 * gamma/log LUT lookup.
 */

import { floorForTolerance, TOLERANCE_MAX_FLOOR } from './heatmapMath';
import type { ViewportNormalizer } from './normalize';

export interface FloorPlanSlice {
  blk: number;
  nRowTaps: number;
  nRowTapsFine: number;
  rowFade: number;
  levelFade: number;
}

export interface LiquidityFloorInput {
  physicalProjection: boolean;
  plan: FloorPlanSlice;
  toleranceValue: number | null;
  explicitFloor: number;
  liquidityMinSize: number;
  decodeScale: number;
  norm: number;
  normalizer: ViewportNormalizer | null;
}

export interface LiquidityFloorUniforms {
  floor: number;
  floorScale: number;
}

/** Compute effective `u_floor` and `u_floorScale` for the active frame plan. */
export function computeLiquidityFloor(input: LiquidityFloorInput): LiquidityFloorUniforms {
  const { plan } = input;
  let floorRows = 1;
  if (!input.physicalProjection) {
    const coarse = plan.nRowTaps * plan.blk;
    if (plan.rowFade > 0) floorRows = 1 + (coarse - 1) * plan.rowFade;
    else if (plan.levelFade > 0) {
      const fine = plan.nRowTapsFine * Math.max(1, plan.blk / 4);
      floorRows = fine + (coarse - fine) * plan.levelFade;
    } else floorRows = coarse;
  }

  const calibratedFloor = input.toleranceValue === null
    ? input.explicitFloor
    : floorForTolerance(input.toleranceValue, input.normalizer);
  const toleranceFloor = Math.min(TOLERANCE_MAX_FLOOR, Math.max(0, calibratedFloor) * floorRows);

  const minSize = Number.isFinite(input.liquidityMinSize) && input.liquidityMinSize > 0
    ? input.liquidityMinSize
    : 0;
  if (minSize <= 0) {
    return {
      floor: toleranceFloor,
      floorScale: 1 / Math.max(1 - toleranceFloor, 1e-6),
    };
  }

  const scale = Number.isFinite(input.decodeScale) && input.decodeScale > 0 ? input.decodeScale : 1;
  const norm = Number.isFinite(input.norm) && input.norm > 0 ? input.norm : 1;
  const absFloor = ((minSize * scale) / Math.max(norm, 1e-9)) * floorRows;
  const floor = Math.max(toleranceFloor, absFloor);
  // Preserve vivid white-point contrast on large surviving walls even when the
  // absolute floor approaches or exceeds the viewport normalization reference.
  const floorScale = 1 / Math.max(1 - Math.min(floor, 0.92), 0.08);
  return { floor, floorScale };
}
