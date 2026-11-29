import { beforeEach, describe, expect, it } from 'vitest';

import { computeLiquidityFloor } from '../gl/liquidityFilter';
import {
  applyFillToPosition,
  paperTradeStore,
  unrealizedPnl,
} from './paperTradeStore';
import {
  formatBasisBps,
  formatFundingCountdown,
  formatFundingPct,
  formatUsdCompact,
  isPerpEligibleMarket,
} from './perpMetrics';
import {
  capabilityChipClass,
  capabilityChipLabel,
  capabilityChips,
} from '../ui/symbols';

describe('liquidity filter (Liquidity Tracker floor)', () => {
  const basePlan = {
    level: 0,
    blk: 1,
    nRowTaps: 1,
    nRowTapsFine: 1,
    rowFade: 0,
    levelFade: 0,
    finerLevel: -1,
    rowDy: 0,
    rowMipSoften: 0,
    rowMipSigma: 0,
    rowMipWeights: new Float32Array(5),
    colsPerPixel: 1,
    smooth: { taps: 1, sigma: 0 },
    taps: { offsets: new Float32Array(9), weights: new Float32Array(9) },
  };

  it('matches legacy tolerance floor bit-identically when liquidityMinSize is 0', () => {
    const res = computeLiquidityFloor({
      physicalProjection: true,
      plan: basePlan,
      toleranceValue: null,
      explicitFloor: 0.25,
      liquidityMinSize: 0,
      decodeScale: 1,
      norm: 100,
      normalizer: null,
    });
    expect(res.floor).toBeCloseTo(0.25, 10);
    expect(res.floorScale).toBeCloseTo(1 / 0.75, 10);
  });

  it('raises the normalized floor when liquidityMinSize exceeds tolerance', () => {
    const res = computeLiquidityFloor({
      physicalProjection: true,
      plan: basePlan,
      toleranceValue: null,
      explicitFloor: 0.1,
      liquidityMinSize: 50,
      decodeScale: 1,
      norm: 100,
      normalizer: null,
    });
    expect(res.floor).toBeCloseTo(0.5, 10);
    expect(res.floorScale).toBeCloseTo(2.0, 10);
  });

  it('allows whale-hunting floors above 0.85 without blowing up floorScale', () => {
    const res = computeLiquidityFloor({
      physicalProjection: true,
      plan: basePlan,
      toleranceValue: null,
      explicitFloor: 0,
      liquidityMinSize: 150,
      decodeScale: 1,
      norm: 100,
      normalizer: null,
    });
    expect(res.floor).toBeCloseTo(1.5, 10);
    expect(Number.isFinite(res.floorScale)).toBe(true);
    expect(res.floorScale).toBeCloseTo(1 / 0.08, 6);
  });
});

describe('paperTradeStore local DOM execution simulator', () => {
  const scope = 'binance-usdm:BTCUSDT';

  beforeEach(() => {
    paperTradeStore._resetForTest();
  });

  it('handles opening, adding, partial close, flip and unrealized P&L accurately', () => {
    let pos = applyFillToPosition(undefined, 'buy', 1, 100);
    expect(pos).toEqual({ qty: 1, avgEntry: 100, realizedPnl: 0 });
    expect(unrealizedPnl(pos, 110)).toBeCloseTo(10, 6);

    pos = applyFillToPosition(pos, 'buy', 1, 120);
    expect(pos.qty).toBeCloseTo(2, 6);
    expect(pos.avgEntry).toBeCloseTo(110, 6);

    // Partial close of 1 at 130 realizes +20, keeps avgEntry 110.
    pos = applyFillToPosition(pos, 'sell', 1, 130);
    expect(pos.qty).toBeCloseTo(1, 6);
    expect(pos.avgEntry).toBeCloseTo(110, 6);
    expect(pos.realizedPnl).toBeCloseTo(20, 6);

    // Flip from +1 @ 110 to -1 @ 100 realizes -10 (cumulative +10) and sets new avgEntry = 100.
    pos = applyFillToPosition(pos, 'sell', 2, 100);
    expect(pos.qty).toBeCloseTo(-1, 6);
    expect(pos.avgEntry).toBeCloseTo(100, 6);
    expect(pos.realizedPnl).toBeCloseTo(10, 6);
    expect(unrealizedPnl(pos, 90)).toBeCloseTo(10, 6);
  });

  it('matches working limit orders on live BBO/trade ticks and supports flatten', () => {
    paperTradeStore.setEnabled(true);
    paperTradeStore.setOrderQty(0.5);
    paperTradeStore.placeLimit(scope, 'buy', 95_000);
    paperTradeStore.placeLimit(scope, 'sell', 96_000);
    expect(paperTradeStore.getState().orders).toHaveLength(2);

    // Ask drops to 95_000 -> limit buy fills, limit sell remains working.
    paperTradeStore.matchMarketTick(scope, { bidPx: 94_999, askPx: 95_000 });
    expect(paperTradeStore.getState().orders).toHaveLength(1);
    expect(paperTradeStore.getState().positions[scope]?.qty).toBeCloseTo(0.5, 6);

    // Flatten at 95_400 closes position (+200 realized) and cancels remaining working orders.
    paperTradeStore.flattenScope(scope, 95_400);
    expect(paperTradeStore.getState().orders).toHaveLength(0);
    expect(paperTradeStore.getState().positions[scope]?.qty).toBe(0);
    expect(paperTradeStore.getState().positions[scope]?.realizedPnl).toBeCloseTo(200, 6);
  });
});

describe('perp metrics helpers and multibook capability chips', () => {
  it('classifies crypto perp eligibility and formats metrics cleanly', () => {
    expect(isPerpEligibleMarket('binance-usdm')).toBe(true);
    expect(isPerpEligibleMarket('multibook-perp')).toBe(true);
    expect(isPerpEligibleMarket('hyperliquid')).toBe(true);
    expect(isPerpEligibleMarket('sim')).toBe(false);
    expect(isPerpEligibleMarket('equity')).toBe(false);
    expect(isPerpEligibleMarket('world-xist')).toBe(false);

    expect(formatFundingPct(0.0001)).toBe('+0.0100%');
    expect(formatFundingPct(-0.00025)).toBe('-0.0250%');
    expect(formatUsdCompact(14_820_000_000)).toBe('$14.82B');
    expect(formatUsdCompact(540_000_000)).toBe('$540.0M');
    expect(formatBasisBps(4.25)).toBe('+4.3 bps');
    expect(formatFundingCountdown(1_000_000 + 3_661_000, 1_000_000)).toBe('01:01:01');
  });

  it('surfaces the MULTIBOOK capability badge cleanly', () => {
    const chips = capabilityChips({
      depth: 'L2',
      aggregated: true,
      tape: 'tick',
      trade_side: 'exchange',
    });
    expect(chips).toContain('MULTIBOOK');
    expect(capabilityChipClass('MULTIBOOK')).toBe('cap cap--depth');
    expect(capabilityChipLabel('MULTIBOOK')).toBe('MULTIBOOK');
  });
});
