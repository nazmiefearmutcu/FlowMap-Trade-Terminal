import { useState } from 'react';
import { useT } from '../i18n/useT';
import { formatPrice } from '../i18n/format';
import {
  paperTradeStore,
  unrealizedPnl,
  usePaperTradeState,
} from '../state/paperTradeStore';
import './PaperTrade.css';

interface Props {
  scope: string;
  bidPx: number | null;
  askPx: number | null;
  lastPx: number | null;
  priceDecimals: number;
}

function fmtSignedPnl(v: number): string {
  if (!Number.isFinite(v) || Math.abs(v) < 1e-6) return '0.00';
  const sign = v > 0 ? '+' : '−';
  return `${sign}${Math.abs(v).toFixed(2)}`;
}

/**
 * Compact institutional Paper Trading control bar inside the DOM Ladder.
 * Purely local simulation (no exchange trading API or keys).
 */
export function PaperTradeBar({
  scope,
  bidPx,
  askPx,
  lastPx,
  priceDecimals,
}: Props): JSX.Element {
  const t = useT();
  const paper = usePaperTradeState();
  const [qtyDraft, setQtyDraft] = useState<string | null>(null);
  const pos = paper.positions[scope];
  const workingCount = paper.orders.filter((o) => o.scope === scope).length;
  const markPx =
    bidPx !== null && askPx !== null ? (bidPx + askPx) / 2 : (lastPx ?? bidPx ?? askPx);
  const buyFillPx = askPx ?? lastPx ?? bidPx;
  const sellFillPx = bidPx ?? lastPx ?? askPx;
  const uPnl = unrealizedPnl(pos, markPx);
  const rPnl = pos?.realizedPnl ?? 0;
  const hasPos = Boolean(pos && Math.abs(pos.qty) > 1e-10);
  const posSide = hasPos && pos ? (pos.qty > 0 ? 'buy' : 'sell') : 'flat';

  const commitQty = (raw: string): void => {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) paperTradeStore.setOrderQty(parsed);
    setQtyDraft(null);
  };

  return (
    <div className="paper-bar" data-testid="paper-trade-bar">
      <div className="paper-bar__top">
        <span className="paper-bar__badge">{t('paper.simBanner')}</span>
        <label className="paper-bar__qty">
          <span>{t('paper.qty')}</span>
          <input
            type="number"
            min="0.0001"
            step="any"
            value={qtyDraft ?? String(paper.orderQty)}
            aria-label={t('paper.qty')}
            data-testid="paper-qty-input"
            onChange={(e) => {
              setQtyDraft(e.target.value);
              const n = Number(e.target.value);
              if (Number.isFinite(n) && n > 0) paperTradeStore.setOrderQty(n);
            }}
            onBlur={(e) => commitQty(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitQty((e.target as HTMLInputElement).value);
            }}
          />
        </label>
        <button
          type="button"
          className="paper-bar__btn paper-bar__btn--ghost"
          onClick={() => paperTradeStore.resetScope(scope)}
          data-testid="paper-reset"
        >
          {t('paper.reset')}
        </button>
      </div>

      <div className="paper-bar__actions">
        <button
          type="button"
          className="paper-bar__btn paper-bar__btn--buy"
          disabled={buyFillPx === null}
          onClick={() => {
            if (buyFillPx !== null) paperTradeStore.placeMarket(scope, 'buy', buyFillPx);
          }}
          data-testid="paper-buy-mkt"
        >
          {t('paper.buyMkt')}
        </button>
        <button
          type="button"
          className="paper-bar__btn paper-bar__btn--sell"
          disabled={sellFillPx === null}
          onClick={() => {
            if (sellFillPx !== null) paperTradeStore.placeMarket(scope, 'sell', sellFillPx);
          }}
          data-testid="paper-sell-mkt"
        >
          {t('paper.sellMkt')}
        </button>
        <button
          type="button"
          className="paper-bar__btn"
          disabled={!hasPos || markPx === null}
          onClick={() => {
            if (markPx !== null) paperTradeStore.flattenScope(scope, markPx);
          }}
          data-testid="paper-flat"
        >
          {t('paper.flat')}
        </button>
        <button
          type="button"
          className="paper-bar__btn"
          disabled={workingCount === 0}
          onClick={() => paperTradeStore.cancelAllForScope(scope)}
          data-testid="paper-cancel-all"
        >
          {t('paper.cancelAll')}{workingCount > 0 ? ` (${workingCount})` : ''}
        </button>
      </div>

      <dl className="paper-bar__stats">
        <div>
          <dt>{t('paper.pos')}</dt>
          <dd data-side={posSide} data-testid="paper-pos">
            {hasPos && pos ? `${pos.qty > 0 ? '+' : ''}${pos.qty.toFixed(4).replace(/\.?0+$/, '')}` : t('paper.flatPos')}
          </dd>
        </div>
        <div>
          <dt>{t('paper.avg')}</dt>
          <dd data-testid="paper-avg">
            {hasPos && pos ? formatPrice(pos.avgEntry, priceDecimals) : '—'}
          </dd>
        </div>
        <div>
          <dt>{t('paper.upnl')}</dt>
          <dd data-sign={uPnl > 1e-6 ? 'pos' : uPnl < -1e-6 ? 'neg' : 'flat'} data-testid="paper-upnl">
            {fmtSignedPnl(uPnl)}
          </dd>
        </div>
        <div>
          <dt>{t('paper.rpnl')}</dt>
          <dd data-sign={rPnl > 1e-6 ? 'pos' : rPnl < -1e-6 ? 'neg' : 'flat'} data-testid="paper-rpnl">
            {fmtSignedPnl(rPnl)}
          </dd>
        </div>
      </dl>
    </div>
  );
}
