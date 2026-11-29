import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../i18n/useT';
import { formatPrice } from '../i18n/format';
import { sidecarFetch } from '../net/serverBase';
import { getSnapshot, subscribe } from '../state/bookStore';
import { useFlowMapStore } from '../state/store';
import { MsgType, SIDE_BUY } from '../proto/types';
import { priceDecimals } from './DomLadder';
import './SecondaryChartPane.css';

type SplitMode = 'synced' | 'compare';
type HtfBucketSec = 15 | 60 | 300;

interface MiniCandle {
  tSec: number;
  o: number;
  h: number;
  l: number;
  c: number;
  buyVol: number;
  sellVol: number;
}

interface CompareQuote {
  price: number | null;
  changePct: number | null;
  spark: number[];
  reachable: boolean;
}

interface Props {
  activeMarket: string;
  activeSymbol: string;
  onClose: () => void;
}

function defaultCompareTarget(market: string, symbol: string): string {
  const low = market.toLowerCase();
  if (low === 'binance-usdm' || low === 'multibook-perp' || low === 'hyperliquid') {
    const base = symbol.replace(/USDT$|USDC$|USD$/i, '') || 'BTC';
    return `binance-spot:${base}USDT`;
  }
  if (low === 'binance-spot' || low === 'multibook-spot') {
    const base = symbol.replace(/USDT$|USDC$|USD$/i, '') || 'BTC';
    return `binance-usdm:${base}USDT`;
  }
  return 'binance-usdm:ETHUSDT';
}

function parseTarget(raw: string): { market: string; symbol: string } | null {
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) return null;
  const market = raw.slice(0, idx).trim();
  const symbol = raw.slice(idx + 1).trim();
  if (!market || !symbol) return null;
  return { market, symbol };
}

function readCanvasPalette(): {
  bg: string;
  grid: string;
  ink: string;
  inkDim: string;
  bid: string;
  ask: string;
  accent: string;
} {
  const s = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string): string => s.getPropertyValue(name).trim() || fallback;
  return {
    bg: pick('--chart-bg', pick('--bg', 'canvas')),
    grid: pick('--line-soft', pick('--chart-grid', 'gray')),
    ink: pick('--chart-ink', pick('--text', 'currentColor')),
    inkDim: pick('--chart-ink-dim', pick('--text-3', 'gray')),
    bid: pick('--accent-bright', pick('--accent', 'green')),
    ask: pick('--sell-bright', pick('--sell', 'red')),
    accent: pick('--chart-accent', pick('--accent', 'blue')),
  };
}

/**
 * Resizable 2D-canvas secondary chart pane (zero extra WebGL2 contexts).
 * - `synced`: live higher-timeframe OHLC candles + buy/sell delta histogram of the active symbol.
 * - `compare`: side-by-side companion instrument price curve + live spread/basis vs primary chart.
 */
export function SecondaryChartPane({ activeMarket, activeSymbol, onClose }: Props): JSX.Element {
  const t = useT();
  const [splitMode, setSplitMode] = useState<SplitMode>('synced');
  const [bucketSec, setBucketSec] = useState<HtfBucketSec>(60);
  const [targetInput, setTargetInput] = useState(() => defaultCompareTarget(activeMarket, activeSymbol));
  const [compareTarget, setCompareTarget] = useState(() => defaultCompareTarget(activeMarket, activeSymbol));
  const [candles, setCandles] = useState<MiniCandle[]>([]);
  const [compare, setCompare] = useState<CompareQuote | null>(null);
  const [primaryPx, setPrimaryPx] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const candlesRef = useRef<MiniCandle[]>([]);
  const epochs = useFlowMapStore((s) => s.epochs);
  const gridEpoch = useFlowMapStore((s) => s.gridEpoch);

  const decimals = useMemo(() => {
    const params = epochs.get(gridEpoch ?? -1);
    return params ? priceDecimals(params.tick) : 2;
  }, [epochs, gridEpoch]);

  // Keep primary mid/last price updated for live spread readout in compare mode.
  useEffect(() => {
    const syncPx = (): void => {
      const snap = getSnapshot();
      const px = snap.bbo ? (snap.bbo.bidPx + snap.bbo.askPx) / 2 : (snap.trades[0]?.price ?? null);
      setPrimaryPx(px);
    };
    syncPx();
    return subscribe(syncPx);
  }, [activeMarket, activeSymbol]);

  // Reset candles when instrument or timeframe changes, and accumulate live trades.
  useEffect(() => {
    candlesRef.current = [];
    setCandles([]);
    if (splitMode !== 'synced') return;

    const pushTrade = (tsMs: number, price: number, size: number, isBuy: boolean): void => {
      if (!Number.isFinite(price) || price <= 0) return;
      const tSec = Math.floor(tsMs / 1000 / bucketSec) * bucketSec;
      const arr = candlesRef.current;
      const last = arr[arr.length - 1];
      if (last && last.tSec === tSec) {
        if (price > last.h) last.h = price;
        if (price < last.l) last.l = price;
        last.c = price;
        if (isBuy) last.buyVol += size;
        else last.sellVol += size;
      } else {
        arr.push({
          tSec,
          o: price,
          h: price,
          l: price,
          c: price,
          buyVol: isBuy ? size : 0,
          sellVol: isBuy ? 0 : size,
        });
        if (arr.length > 90) arr.shift();
      }
    };

    // Seed from existing tape ring so pane populates immediately.
    const existing = getSnapshot().trades;
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      const tr = existing[i];
      pushTrade(Number(tr.tsNs / 1_000_000n), tr.price, tr.size, tr.side === SIDE_BUY);
    }
    setCandles([...candlesRef.current]);

    const off = useFlowMapStore.getState().onStream((msg) => {
      if (msg.type === MsgType.TRADE) {
        pushTrade(Number(msg.ts_ns / 1_000_000n), msg.price, msg.size, msg.side === SIDE_BUY);
      }
    });
    const timer = window.setInterval(() => setCandles([...candlesRef.current]), 250);
    return () => {
      off();
      window.clearInterval(timer);
    };
  }, [activeMarket, activeSymbol, splitMode, bucketSec]);

  // Poll `/api/quote` for the selected comparison instrument every 4 seconds.
  useEffect(() => {
    if (splitMode !== 'compare') return;
    const parsed = parseTarget(compareTarget);
    if (!parsed) {
      setCompare(null);
      return;
    }
    let alive = true;
    let ac: AbortController | null = null;
    const load = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      ac?.abort();
      ac = new AbortController();
      try {
        const qs = new URLSearchParams({ market: parsed.market, symbol: parsed.symbol });
        const resp = await sidecarFetch(`/api/quote?${qs.toString()}`, {
          signal: ac.signal,
        });
        if (!resp.ok || !alive) return;
        const body = (await resp.json()) as {
          price?: number | null;
          change_pct?: number | null;
          spark?: number[];
          reachable?: boolean;
        };
        if (!alive) return;
        setCompare({
          price: typeof body.price === 'number' && Number.isFinite(body.price) ? body.price : null,
          changePct:
            typeof body.change_pct === 'number' && Number.isFinite(body.change_pct)
              ? body.change_pct
              : null,
          spark: Array.isArray(body.spark) ? body.spark.filter((n) => Number.isFinite(n)) : [],
          reachable: Boolean(body.reachable),
        });
      } catch {
        /* retain previous comparison quote on transient failure */
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 4000);
    return () => {
      alive = false;
      ac?.abort();
      window.clearInterval(timer);
    };
  }, [splitMode, compareTarget]);

  // DPR-aware 2D canvas painter for both synced HTF candles and compare sparkline.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = (): void => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const pal = readCanvasPalette();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, w, h);

      const padR = 64;
      const padT = 14;
      const padB = 20;
      const plotW = Math.max(20, w - padR - 8);
      const plotH = Math.max(20, h - padT - padB);

      // Subtle horizontal gridlines.
      ctx.strokeStyle = pal.grid;
      ctx.lineWidth = 1;
      for (let g = 0; g <= 4; g += 1) {
        const gy = Math.round(padT + (plotH * g) / 4) + 0.5;
        ctx.beginPath();
        ctx.moveTo(8, gy);
        ctx.lineTo(w - padR, gy);
        ctx.stroke();
      }

      if (splitMode === 'synced') {
        if (candles.length === 0) return;
        const priceH = plotH * 0.76;
        const volTop = padT + priceH + 8;
        const volH = Math.max(10, plotH - priceH - 8);
        let lo = Number.POSITIVE_INFINITY;
        let hi = Number.NEGATIVE_INFINITY;
        let maxVol = 0;
        for (const c of candles) {
          if (c.l < lo) lo = c.l;
          if (c.h > hi) hi = c.h;
          const v = c.buyVol + c.sellVol;
          if (v > maxVol) maxVol = v;
        }
        const span = Math.max(hi - lo, Math.max(hi * 1e-5, 1e-6));
        const yOf = (p: number): number => padT + priceH - ((p - lo) / span) * priceH;
        const step = plotW / Math.max(candles.length, 12);
        const bodyW = Math.max(2, Math.min(10, step * 0.68));

        for (let i = 0; i < candles.length; i += 1) {
          const c = candles[i];
          const x = 8 + (i + 0.5) * step;
          const up = c.c >= c.o;
          ctx.strokeStyle = up ? pal.bid : pal.ask;
          ctx.fillStyle = up ? pal.bid : pal.ask;
          ctx.beginPath();
          ctx.moveTo(x, yOf(c.h));
          ctx.lineTo(x, yOf(c.l));
          ctx.stroke();
          const yO = yOf(c.o);
          const yC = yOf(c.c);
          const top = Math.min(yO, yC);
          const bh = Math.max(1.5, Math.abs(yC - yO));
          ctx.fillRect(x - bodyW / 2, top, bodyW, bh);

          // Volume bar with delta tint.
          const tot = c.buyVol + c.sellVol;
          if (maxVol > 0 && tot > 0) {
            const vh = (tot / maxVol) * volH;
            ctx.fillStyle = c.buyVol >= c.sellVol ? pal.bid : pal.ask;
            ctx.globalAlpha = 0.55;
            ctx.fillRect(x - bodyW / 2, volTop + volH - vh, bodyW, vh);
            ctx.globalAlpha = 1;
          }
        }

        // Right-axis labels.
        ctx.fillStyle = pal.inkDim;
        ctx.font = '11px monospace';
        ctx.textAlign = 'left';
        ctx.fillText(formatPrice(hi, decimals), w - padR + 4, padT + 10);
        ctx.fillText(formatPrice(lo, decimals), w - padR + 4, padT + priceH);
        const last = candles[candles.length - 1];
        const ly = yOf(last.c);
        ctx.fillStyle = pal.accent;
        ctx.fillText(formatPrice(last.c, decimals), w - padR + 4, Math.min(padT + priceH, Math.max(padT + 10, ly + 4)));
      } else {
        const pts = compare?.spark ?? [];
        if (pts.length < 2) return;
        let lo = Math.min(...pts);
        let hi = Math.max(...pts);
        if (compare?.price != null) {
          lo = Math.min(lo, compare.price);
          hi = Math.max(hi, compare.price);
        }
        const span = Math.max(hi - lo, Math.max(hi * 1e-5, 1e-6));
        const yOf = (p: number): number => padT + plotH - ((p - lo) / span) * plotH;
        const step = plotW / (pts.length - 1);

        ctx.strokeStyle = pal.accent;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i += 1) {
          const x = 8 + i * step;
          const y = yOf(pts[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        ctx.fillStyle = pal.inkDim;
        ctx.font = '11px monospace';
        ctx.textAlign = 'left';
        ctx.fillText(formatPrice(hi, decimals), w - padR + 4, padT + 10);
        ctx.fillText(formatPrice(lo, decimals), w - padR + 4, padT + plotH);
        const last = compare?.price ?? pts[pts.length - 1];
        ctx.fillStyle = pal.ink;
        ctx.fillText(formatPrice(last, decimals), w - padR + 4, Math.min(padT + plotH, Math.max(padT + 10, yOf(last) + 4)));
      }
    };

    draw();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [splitMode, candles, compare, decimals]);

  const spreadDiff =
    splitMode === 'compare' && primaryPx !== null && compare?.price != null
      ? primaryPx - compare.price
      : null;
  const spreadBps =
    spreadDiff !== null && compare?.price != null && compare.price > 0
      ? (spreadDiff / compare.price) * 10_000
      : null;

  return (
    <aside className="split-pane" data-testid="secondary-chart-pane">
      <header className="split-pane__head">
        <div className="split-pane__tabs" role="group">
          <button
            type="button"
            aria-pressed={splitMode === 'synced'}
            onClick={() => setSplitMode('synced')}
            data-testid="split-mode-synced"
          >
            {t('multichart.synced')}
          </button>
          <button
            type="button"
            aria-pressed={splitMode === 'compare'}
            onClick={() => setSplitMode('compare')}
            data-testid="split-mode-compare"
          >
            {t('multichart.compare')}
          </button>
        </div>

        {splitMode === 'synced' ? (
          <div className="split-pane__tfs" role="group">
            {([15, 60, 300] as const).map((sec) => (
              <button
                key={sec}
                type="button"
                aria-pressed={bucketSec === sec}
                onClick={() => setBucketSec(sec)}
              >
                {sec < 60 ? `${sec}s` : `${sec / 60}m`}
              </button>
            ))}
          </div>
        ) : (
          <form
            className="split-pane__form"
            onSubmit={(e) => {
              e.preventDefault();
              setCompareTarget(targetInput.trim());
            }}
          >
            <input
              type="text"
              value={targetInput}
              placeholder={t('multichart.symbolPlaceholder')}
              onChange={(e) => setTargetInput(e.target.value)}
              data-testid="split-compare-input"
            />
            <button type="submit">{t('multichart.apply')}</button>
          </form>
        )}

        <button
          type="button"
          className="split-pane__close"
          aria-label={t('multichart.close')}
          title={t('multichart.close')}
          onClick={onClose}
          data-testid="split-pane-close"
        >
          ×
        </button>
      </header>

      <div className="split-pane__meta">
        <strong>
          {splitMode === 'synced' ? `${activeMarket}:${activeSymbol}` : compareTarget}
        </strong>
        {splitMode === 'compare' && spreadDiff !== null && spreadBps !== null && (
          <span className="split-pane__spread" data-testid="split-spread">
            {t('multichart.spread')}: {spreadDiff >= 0 ? '+' : ''}{formatPrice(spreadDiff, decimals)} ({spreadBps >= 0 ? '+' : ''}{spreadBps.toFixed(1)} bps)
          </span>
        )}
        {splitMode === 'synced' && (
          <span className="split-pane__spread">
            {candles.length} {t('multichart.candles')}
          </span>
        )}
      </div>

      <div className="split-pane__body">
        <canvas ref={canvasRef} className="split-pane__canvas" data-testid="split-chart-canvas" />
        {splitMode === 'synced' && candles.length === 0 && (
          <div className="split-pane__empty">{t('multichart.noData')}</div>
        )}
        {splitMode === 'compare' && (!compare || compare.spark.length < 2) && (
          <div className="split-pane__empty">{t('multichart.loading')}</div>
        )}
      </div>
    </aside>
  );
}
