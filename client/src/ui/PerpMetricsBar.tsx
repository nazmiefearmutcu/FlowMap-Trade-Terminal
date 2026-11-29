import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/useT';
import { formatPrice } from '../i18n/format';
import {
  formatBasisBps,
  formatFundingCountdown,
  formatFundingPct,
  formatUsdCompact,
  usePerpMetrics,
} from '../state/perpMetrics';
import './PerpMetricsBar.css';

interface Props {
  market: string | undefined;
  symbol: string | undefined;
  mode: string | undefined;
  priceDecimals: number;
}

/**
 * Compact cross-exchange crypto perpetual telemetry strip (Funding, OI, Basis)
 * with a clickable popover comparing Binance, Bybit, OKX and Hyperliquid.
 * Renders nothing on non-crypto markets or replay sessions.
 */
export function PerpMetricsBar({ market, symbol, mode, priceDecimals }: Props): JSX.Element | null {
  const t = useT();
  const data = usePerpMetrics(market, symbol, mode);
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
  }, [market, symbol]);

  useEffect(() => {
    if (!data || data.status !== 'ok') return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [data]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onClick = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  if (!data || data.status !== 'ok') return null;

  const primaryRow = data.venues.find((v) => v.venue === data.primaryVenue && v.status === 'ok')
    ?? data.venues.find((v) => v.status === 'ok');
  const funding = data.aggregate.avgFundingRate8h;
  const fundingSign = funding !== null && funding > 0 ? 'pos' : funding !== null && funding < 0 ? 'neg' : 'flat';
  const basis = data.aggregate.avgBasisBps;
  const basisSign = basis !== null && basis > 0 ? 'pos' : basis !== null && basis < 0 ? 'neg' : 'flat';
  const countdown = formatFundingCountdown(primaryRow?.nextFundingMs, nowMs);

  return (
    <div className="perp-metrics" ref={wrapRef} data-testid="perp-metrics-bar">
      <button
        type="button"
        className="perp-metrics__trigger"
        aria-expanded={open}
        title={t('perp.expandTitle')}
        onClick={() => setOpen((v) => !v)}
        data-testid="perp-metrics-trigger"
      >
        <span className="perp-metrics__item">
          <span className="perp-metrics__k">{t('perp.funding')}</span>
          <strong className="perp-metrics__v" data-sign={fundingSign} data-testid="perp-funding">
            {formatFundingPct(funding)}
          </strong>
          {countdown && <span className="perp-metrics__sub">{countdown}</span>}
        </span>
        <span className="perp-metrics__item">
          <span className="perp-metrics__k">{t('perp.oi')}</span>
          <strong className="perp-metrics__v" data-testid="perp-oi">
            {formatUsdCompact(data.aggregate.totalOpenInterestUsd)}
          </strong>
        </span>
        <span className="perp-metrics__item">
          <span className="perp-metrics__k">{t('perp.basis')}</span>
          <strong className="perp-metrics__v" data-sign={basisSign} data-testid="perp-basis">
            {formatBasisBps(basis)}
          </strong>
        </span>
        {data.stale && <span className="perp-metrics__stale">{t('perp.stale')}</span>}
      </button>

      {open && (
        <div
          className="perp-metrics__popover"
          role="dialog"
          aria-label={t('perp.venuesTitle', { base: data.base ?? '' })}
          data-testid="perp-metrics-popover"
        >
          <div className="perp-metrics__head">
            <span>{t('perp.venuesTitle', { base: data.base ?? '' })}</span>
            <span className="perp-metrics__count">
              {t('perp.activeCount', { count: data.aggregate.activeVenues })}
            </span>
          </div>
          <table className="perp-metrics__table">
            <thead>
              <tr>
                <th>{t('perp.venue')}</th>
                <th>{t('perp.funding')}</th>
                <th>{t('perp.annualized')}</th>
                <th>{t('perp.oi')}</th>
                <th>{t('perp.mark')}</th>
                <th>{t('perp.basis')}</th>
              </tr>
            </thead>
            <tbody>
              {data.venues.map((row) => {
                const sign = row.fundingRate !== null && row.fundingRate > 0
                  ? 'pos' : row.fundingRate !== null && row.fundingRate < 0 ? 'neg' : 'flat';
                return (
                  <tr key={row.venue} data-status={row.status}>
                    <td className="perp-metrics__venue">{row.venue}</td>
                    <td data-sign={sign}>{formatFundingPct(row.fundingRate)}</td>
                    <td data-sign={sign}>
                      {row.annualizedFundingPct !== null ? `${row.annualizedFundingPct > 0 ? '+' : ''}${row.annualizedFundingPct.toFixed(1)}%` : '—'}
                    </td>
                    <td>{formatUsdCompact(row.openInterestUsd)}</td>
                    <td>{row.markPrice !== null ? formatPrice(row.markPrice, priceDecimals) : '—'}</td>
                    <td>{formatBasisBps(row.basisBps)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
