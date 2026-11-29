import { useEffect, useState } from 'react';
import { sidecarFetch } from '../net/serverBase';

export interface PerpVenueMetric {
  venue: string;
  status: 'ok' | 'unlisted' | 'unreachable';
  markPrice: number | null;
  indexPrice: number | null;
  basisBps: number | null;
  fundingRate: number | null;
  annualizedFundingPct: number | null;
  nextFundingMs: number | null;
  openInterest: number | null;
  openInterestUsd: number | null;
}

export interface PerpAggregateMetric {
  avgFundingRate8h: number | null;
  avgAnnualizedFundingPct: number | null;
  avgBasisBps: number | null;
  totalOpenInterestUsd: number | null;
  activeVenues: number;
}

export interface PerpDerivativesSnapshot {
  status: 'ok' | 'unsupported' | 'unreachable';
  base: string | null;
  primaryVenue: string | null;
  capturedMs: number;
  stale: boolean;
  venues: PerpVenueMetric[];
  aggregate: PerpAggregateMetric;
}

const POLL_MS = 15_000;

const NON_CRYPTO_PREFIXES = ['sim', 'equity', 'world-', 'futures-', 'forex', 'indices', 'bonds'];

/** True when `market` is a crypto venue that can display cross-exchange perp metrics. */
export function isPerpEligibleMarket(market: string | undefined): boolean {
  if (!market) return false;
  const low = market.trim().toLowerCase();
  if (!low) return false;
  for (const prefix of NON_CRYPTO_PREFIXES) {
    if (low === prefix || low.startsWith(prefix)) return false;
  }
  return true;
}

/** Format a funding rate (e.g. `0.0001` → `+0.0100%`). */
export function formatFundingPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(4)}%`;
}

/** Format a compact USD notional (e.g. `$14.8B`, `$620M`, `$42.5K`). */
export function formatUsdCompact(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return '—';
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

/** Format basis in bps (`+3.4 bps`). */
export function formatBasisBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—';
  const sign = bps > 0 ? '+' : '';
  return `${sign}${bps.toFixed(1)} bps`;
}

/** Format countdown to `nextFundingMs` as `HH:MM:SS`, or null when unavailable. */
export function formatFundingCountdown(nextMs: number | null | undefined, nowMs: number): string | null {
  if (nextMs === null || nextMs === undefined || !Number.isFinite(nextMs)) return null;
  const diffSec = Math.max(0, Math.floor((nextMs - nowMs) / 1000));
  if (diffSec > 24 * 3600) return null;
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Visibility-gated, abort-safe poller for `/api/crypto/derivatives`. */
export function usePerpMetrics(
  market: string | undefined,
  symbol: string | undefined,
  mode: string | undefined,
): PerpDerivativesSnapshot | null {
  const eligible = mode !== 'replay' && isPerpEligibleMarket(market) && Boolean(symbol);
  const [data, setData] = useState<PerpDerivativesSnapshot | null>(null);

  useEffect(() => {
    if (!eligible || !market || !symbol) {
      setData(null);
      return;
    }
    let alive = true;
    let ac: AbortController | null = null;
    const load = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      ac?.abort();
      ac = new AbortController();
      try {
        const qs = new URLSearchParams({ market, symbol });
        const resp = await sidecarFetch(`/api/crypto/derivatives?${qs.toString()}`, {
          signal: ac.signal,
        });
        if (!resp.ok || !alive) return;
        const json = (await resp.json()) as PerpDerivativesSnapshot;
        if (alive && json && typeof json.status === 'string') {
          setData(json);
        }
      } catch {
        /* transient network / abort: retain last snapshot */
      }
    };
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, POLL_MS);
    const onVis = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      ac?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [eligible, market, symbol]);

  return eligible ? data : null;
}
