import { useEffect, useState } from 'react';
import { priceToRow as scalePriceToRow, scaleFromEpoch } from '../gl/priceScale';
import type { Renderer } from '../gl/renderer';
import { useT } from '../i18n/useT';
import { formatPrice } from '../i18n/format';
import { getSnapshot, subscribe } from '../state/bookStore';
import {
  paperTradeStore,
  unrealizedPnl,
  usePaperTradeState,
} from '../state/paperTradeStore';
import { useFlowMapStore } from '../state/store';
import { priceDecimals } from './DomLadder';
import './PaperTrade.css';

interface Props {
  rendererRef: { readonly current: Renderer | null };
  scope: string;
}

/**
 * Interactive chart overlay rendering the active Paper Position average entry
 * line (with live uPnL + Flat button) and working Limit Order lines (with
 * one-click cancel) aligned to the WebGL viewport via `renderer.overlayRowCss`.
 */
function fmtQty(qty: number): string {
  const abs = Math.abs(qty);
  return Number(abs.toFixed(6)).toString();
}

export function PaperTradeOverlay({ rendererRef, scope }: Props): JSX.Element | null {
  const t = useT();
  const paper = usePaperTradeState();
  const epochs = useFlowMapStore((s) => s.epochs);
  const gridEpoch = useFlowMapStore((s) => s.gridEpoch);
  const mode = useFlowMapStore((s) => s.subscription?.mode ?? 'live');
  const [, setTick] = useState(0);
  const [markPx, setMarkPx] = useState<number | null>(null);

  useEffect(() => {
    if (!paper.enabled) return;
    const r = rendererRef.current;
    let viewRaf = 0;
    const offView = r?.onViewChanged(() => {
      if (viewRaf) return;
      viewRaf = requestAnimationFrame(() => {
        viewRaf = 0;
        setTick((n) => n + 1);
      });
    });
    const offBook = subscribe(() => {
      const snap = getSnapshot();
      const bbo = snap.bbo;
      const last = snap.trades[0]?.price ?? null;
      const nextMark = bbo ? (bbo.bidPx + bbo.askPx) / 2 : last;
      setMarkPx(nextMark);
      if (mode !== 'replay') {
        paperTradeStore.matchMarketTick(scope, {
          bidPx: bbo?.bidPx ?? null,
          askPx: bbo?.askPx ?? null,
          lastPrice: last,
        });
      }
    });
    const timer = window.setInterval(() => setTick((n) => n + 1), 250);
    return () => {
      if (viewRaf) cancelAnimationFrame(viewRaf);
      offView?.();
      offBook();
      window.clearInterval(timer);
    };
  }, [paper.enabled, rendererRef, scope, mode]);

  if (!paper.enabled) return null;

  const r = rendererRef.current;
  const params = epochs.get(gridEpoch ?? -1);
  if (!r || !params) return null;

  const scale = scaleFromEpoch(params);
  const decimals = priceDecimals(params.tick);
  const pos = paper.positions[scope];
  const hasPos = Boolean(pos && Math.abs(pos.qty) > 1e-10);
  const working = paper.orders.filter((o) => o.scope === scope);

  const yOf = (price: number): number | null => {
    const row = scalePriceToRow(scale, price);
    if (!Number.isFinite(row)) return null;
    const y = r.overlayRowCss(row);
    return Number.isFinite(y) && y >= -12 && y <= 4000 ? y : null;
  };

  const entryY = hasPos && pos ? yOf(pos.avgEntry) : null;
  const uPnl = hasPos && pos ? unrealizedPnl(pos, markPx) : 0;

  if (entryY === null && working.length === 0) return null;

  return (
    <div className="paper-overlay" aria-hidden="false" data-testid="paper-trade-overlay">
      {entryY !== null && pos && (
        <div
          className="paper-line paper-line--entry"
          data-side={pos.qty > 0 ? 'buy' : 'sell'}
          style={{ top: `${entryY.toFixed(1)}px` }}
          data-testid="paper-entry-line"
        >
          <span className="paper-line__tag">
            <strong>{t('paper.entryTag')}</strong>
            <span>{pos.qty > 0 ? `+${fmtQty(pos.qty)}` : `−${fmtQty(pos.qty)}`} @ {formatPrice(pos.avgEntry, decimals)}</span>
            <em data-sign={uPnl > 1e-6 ? 'pos' : uPnl < -1e-6 ? 'neg' : 'flat'}>
              {uPnl >= 0 ? `+${uPnl.toFixed(2)}` : `−${Math.abs(uPnl).toFixed(2)}`}
            </em>
            {markPx !== null && (
              <button
                type="button"
                className="paper-line__act"
                onClick={() => paperTradeStore.flattenScope(scope, markPx)}
                title={t('paper.flat')}
              >
                ×
              </button>
            )}
          </span>
        </div>
      )}

      {working.map((order) => {
        const y = yOf(order.price);
        if (y === null) return null;
        return (
          <div
            key={order.id}
            className="paper-line paper-line--order"
            data-side={order.side}
            style={{ top: `${y.toFixed(1)}px` }}
            data-testid="paper-order-line"
          >
            <span className="paper-line__tag">
              <strong>{order.side === 'buy' ? t('paper.limitBuy') : t('paper.limitSell')}</strong>
              <span>{fmtQty(order.qty)} @ {formatPrice(order.price, decimals)}</span>
              <button
                type="button"
                className="paper-line__act"
                aria-label={t('paper.cancelOrder')}
                title={t('paper.cancelOrder')}
                onClick={() => paperTradeStore.cancelOrder(order.id)}
              >
                ×
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}
