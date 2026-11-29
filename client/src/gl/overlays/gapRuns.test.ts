import { describe, expect, it } from 'vitest';

import { GridMap, type TimeMap } from './coords';
import { splitTimeGapRuns } from './gapRuns';

const DIMS = { drawW: 800, drawH: 400, cssW: 800, cssH: 400 };
const PRICE = { p0: 100, step: 0.5 };
const VIEW = { colOffset: 0, colScale: 20, rowOffset: 0, rowScale: 20 };

describe('splitTimeGapRuns', () => {
  it('passes uniform streams without TimeMap.slots straight through as one run', () => {
    const gm = new GridMap(VIEW, DIMS, { anchorSeq: 0, anchorT0Ns: 0n, dtNs: 250_000_000 }, PRICE);
    const pts = [{ col: 0 }, { col: 1 }, { col: 2 }, { col: 3 }];
    expect(splitTimeGapRuns(pts, gm)).toEqual([pts]);
  });

  it('keeps contiguous 1-minute candle seams connected as one run', () => {
    const time: TimeMap = {
      anchorSeq: 3,
      anchorT0Ns: 180_000_000_000n,
      dtNs: 250_000_000,
      slots: { startSeq: 0, t0: Float64Array.from([0, 60e9, 120e9, 180e9]) },
    };
    const gm = new GridMap(VIEW, DIMS, time, PRICE);
    const pts = [{ col: 0 }, { col: 1 }, { col: 2 }, { col: 3 }];
    expect(splitTimeGapRuns(pts, gm)).toEqual([pts]);
  });

  it('splits into separate runs across multi-hour recording gaps', () => {
    const minNs = 60e9;
    const gapNs = 4 * 3600e9;
    const time: TimeMap = {
      anchorSeq: 5,
      anchorT0Ns: BigInt(gapNs + 2 * minNs),
      dtNs: 250_000_000,
      slots: {
        startSeq: 0,
        t0: Float64Array.from([0, minNs, 2 * minNs, gapNs, gapNs + minNs, gapNs + 2 * minNs]),
      },
    };
    const gm = new GridMap(VIEW, DIMS, time, PRICE);
    const pts = [0, 1, 2, 3, 4, 5].map(col => ({ col }));
    expect(splitTimeGapRuns(pts, gm)).toEqual([
      [{ col: 0 }, { col: 1 }, { col: 2 }],
      [{ col: 3 }, { col: 4 }, { col: 5 }],
    ]);
  });
});
