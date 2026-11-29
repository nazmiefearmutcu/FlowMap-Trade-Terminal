import { priceScaleKey, priceToRow, rowToPrice, type PriceScale } from './priceScale';
import type { ColRange, NormalizeSource, RowRange } from './normalize';

export interface ColumnContributionLike {
  readonly histogram: Int32Array;
  readonly key: string | null;
  readonly scale: PriceScale | null;
  readonly rows: Uint16Array | Uint32Array;
}

export interface SpatialHistogramLike {
  readonly scale: PriceScale;
  readonly bands: Map<number, Int32Array[]>;
  readonly counts: Map<number, number>;
  readonly columns: Set<number>;
}

export interface ExactMergeContext {
  readonly bins: number;
  readonly binScale: number;
  readonly channel: number;
  readonly rowBand: number;
  readonly binOf: (value: number) => number;
  readonly sourceColumn?: (col: number) => NormalizeSource | null;
  readonly spatialTiles: ReadonlyMap<number, ReadonlyMap<string, SpatialHistogramLike>>;
  readonly admittedColumns: ReadonlyMap<number, ReadonlySet<number>>;
  readonly replaceableColumns: ReadonlyMap<number, ColumnContributionLike>;
}

/** Stable key of a native price scale, memoized per object (no JSON per column). */
const scaleKeys = new WeakMap<PriceScale, string>();
export function scaleKeyOf(scale: PriceScale): string {
  let key = scaleKeys.get(scale);
  if (key === undefined) {
    key = priceScaleKey(scale);
    scaleKeys.set(scale, key);
  }
  return key;
}

export function rowBounds(scale: PriceScale | null, view: RowRange, lo: number, hi: number): [number, number] {
  const physical = scale !== null && view.priceLo !== undefined && view.priceHi !== undefined && view.priceHi > view.priceLo;
  const step = scale?.kind === 'hybrid' ? scale.coreStep : scale?.step ?? 1;
  const epsilon = physical ? Math.max(1e-10, Number.EPSILON * Math.max(Math.abs(view.priceLo!), Math.abs(view.priceHi!), 1) / step * 4) : 0;
  const sLo = Number.isFinite(lo) ? lo : 0;
  const sHi = Number.isFinite(hi) ? hi : (scale?.rows ?? 0) - 1;
  return [
    Math.max(0, physical ? Math.floor(sLo + 0.5 + epsilon) : Math.ceil(sLo - 0.5)),
    Math.min((scale?.rows ?? Infinity) - 1, physical ? Math.ceil(sHi + 0.5 - epsilon) - 1 : Math.floor(sHi + 0.5)),
  ];
}

/**
 * Only boundary bands (at most 128 native rows per map) read resident sources.
 * Whole inner bands remain precomputed. A spatial-index budget fallback reads
 * those same exact quantities, never discards history.
 */
export function mergeExactTile(
  ctx: ExactMergeContext,
  tile: number,
  row: RowRange,
  merged: Int32Array,
  key?: string,
  band?: number,
  visibleCols?: ColRange,
): number {
  let total = 0;
  const columns = key ? ctx.spatialTiles.get(tile)?.get(key)?.columns : ctx.admittedColumns.get(tile);
  const bins = ctx.bins;
  const maxBin = bins - 1;
  const channel = ctx.channel;
  for (const col of columns ?? []) {
    if (visibleCols && (col < visibleCols.oldest || col > visibleCols.newest)) continue;
    const source = ctx.sourceColumn?.(col) ?? null;
    const contribution = source ? null : ctx.replaceableColumns.get(col);
    const scale = source?.scale ?? contribution?.scale ?? null;
    if (key && (scale ? scaleKeyOf(scale) : null) !== key) continue;
    if (!source && !contribution) continue;
    const lo = scale && row.priceLo !== undefined ? priceToRow(scale, row.priceLo) : row.lo;
    const hi = scale && row.priceHi !== undefined ? priceToRow(scale, row.priceHi) : row.hi;
    const bounds = rowBounds(scale, row, lo, hi);
    const first = Math.max(bounds[0], band === undefined ? 0 : band * ctx.rowBand);
    const last = Math.min(bounds[1], band === undefined ? Infinity : (band + 1) * ctx.rowBand - 1);
    const reference = scale?.kind === 'hybrid' ? scale.coreStep : scale?.step ?? 1;
    const shift = row.referenceStep && reference > 0 ? Math.log(row.referenceStep / reference) * ctx.binScale : 0;
    if (source) {
      const bid = source.bid;
      const ask = source.ask;
      const rowEnd = Math.min(last, bid.length - 1);
      const isHybrid = scale?.kind === 'hybrid';
      const coreStart = isHybrid ? scale.dnRows + 0.5 : 0;
      const coreEnd = isHybrid ? scale.dnRows + scale.coreRows - 0.5 : 0;
      for (let r = first; r <= rowEnd; r++) {
        let b = bid[r];
        let a = ask !== null ? ask[r] : 0;
        if (!(b > 0 || a > 0)) continue;
        if (isHybrid && (r < coreStart || r > coreEnd)) {
          const width = rowToPrice(scale, r + 0.5) - rowToPrice(scale, r - 0.5);
          const factor = reference / Math.max(width, Number.MIN_VALUE);
          b = Math.fround(b * factor);
          a = Math.fround(a * factor);
        }
        const value = channel === 1 ? b : channel === 2 ? a : b + a;
        if (value > 0) {
          const bin = ctx.binOf(value);
          if (shift === 0) {
            merged[bin]++;
          } else {
            const idx = Math.round(bin + shift);
            merged[idx < 0 ? 0 : idx > maxBin ? maxBin : idx]++;
          }
          total++;
        }
      }
    } else if (contribution) {
      const chIdx = 1 + Math.max(0, Math.min(2, channel));
      const rows = contribution.rows;
      for (let i = 0; i < rows.length; i += 4) {
        const r = rows[i];
        const bin = rows[i + chIdx] - 1;
        if (r >= first && r <= last && bin >= 0) {
          if (shift === 0) {
            merged[bin]++;
          } else {
            const idx = Math.round(bin + shift);
            merged[idx < 0 ? 0 : idx > maxBin ? maxBin : idx]++;
          }
          total++;
        }
      }
    }
  }
  return total;
}
