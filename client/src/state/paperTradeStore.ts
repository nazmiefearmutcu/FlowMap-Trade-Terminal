/**
 * Local-only Paper Trading DOM execution simulator.
 *
 * Security invariant (SECURITY.md): NEVER connects to any exchange trading API
 * and NEVER accepts trading/withdrawal API keys. All orders, fills and P&L are
 * simulated purely in browser memory + localStorage against live quotes/prints.
 */

import { useSyncExternalStore } from 'react';
import { safeLocalStorage } from './safeStorage';

export type PaperSide = 'buy' | 'sell';

export interface PaperOrder {
  id: string;
  scope: string;
  side: PaperSide;
  price: number;
  qty: number;
  createdAt: number;
}

export interface PaperPosition {
  /** Signed quantity: >0 long, <0 short, 0 flat. */
  qty: number;
  avgEntry: number;
  realizedPnl: number;
}

export interface PaperState {
  enabled: boolean;
  orderQty: number;
  orders: PaperOrder[];
  positions: Record<string, PaperPosition>;
}

const STORAGE_KEY = 'flowmap.paper.v1';
const EPS = 1e-10;
const MAX_ORDERS_PER_SCOPE = 24;

const DEFAULT_STATE: PaperState = {
  enabled: false,
  orderQty: 0.1,
  orders: [],
  positions: {},
};

let seq = 1;
const listeners = new Set<() => void>();

function loadInitial(): PaperState {
  const storage = safeLocalStorage();
  if (!storage) return { ...DEFAULT_STATE };
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_STATE };
    const parsed = JSON.parse(raw) as Partial<PaperState>;
    const orderQty =
      typeof parsed.orderQty === 'number' && Number.isFinite(parsed.orderQty) && parsed.orderQty > 0
        ? parsed.orderQty
        : DEFAULT_STATE.orderQty;
    const orders: PaperOrder[] = Array.isArray(parsed.orders)
      ? parsed.orders.filter(
        (o): o is PaperOrder =>
          Boolean(o)
            && typeof o.id === 'string'
            && typeof o.scope === 'string'
            && (o.side === 'buy' || o.side === 'sell')
            && typeof o.price === 'number' && Number.isFinite(o.price) && o.price > 0
            && typeof o.qty === 'number' && Number.isFinite(o.qty) && o.qty > 0,
      )
      : [];
    const positions: Record<string, PaperPosition> = {};
    if (parsed.positions && typeof parsed.positions === 'object') {
      for (const [k, v] of Object.entries(parsed.positions)) {
        if (
          v
          && typeof v.qty === 'number' && Number.isFinite(v.qty)
          && typeof v.avgEntry === 'number' && Number.isFinite(v.avgEntry)
          && typeof v.realizedPnl === 'number' && Number.isFinite(v.realizedPnl)
        ) {
          positions[k] = { qty: v.qty, avgEntry: v.avgEntry, realizedPnl: v.realizedPnl };
        }
      }
    }
    return {
      // Keep opt-in per session on fresh load if never explicitly enabled.
      enabled: parsed.enabled === true,
      orderQty,
      orders,
      positions,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

let state: PaperState = loadInitial();

function persist(): void {
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* ignore storage quota failures */
  }
}

function commit(next: PaperState): void {
  state = next;
  persist();
  for (const fn of listeners) fn();
}

/** Apply a fill of `(side, qty, fillPrice)` to a position, updating avgEntry and realizedPnl. */
export function applyFillToPosition(
  current: PaperPosition | undefined,
  side: PaperSide,
  qty: number,
  fillPrice: number,
): PaperPosition {
  const prev = current ?? { qty: 0, avgEntry: 0, realizedPnl: 0 };
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(fillPrice) || fillPrice <= 0) {
    return prev;
  }
  const signedDelta = side === 'buy' ? qty : -qty;
  const prevQty = prev.qty;
  const nextQty = prevQty + signedDelta;

  // Flat or adding to existing side: weighted average entry price.
  if (Math.abs(prevQty) < EPS || (prevQty > 0 && signedDelta > 0) || (prevQty < 0 && signedDelta < 0)) {
    const absPrev = Math.abs(prevQty);
    const absNext = absPrev + qty;
    const avgEntry = absNext > EPS ? (absPrev * prev.avgEntry + qty * fillPrice) / absNext : 0;
    return { qty: nextQty, avgEntry, realizedPnl: prev.realizedPnl };
  }

  // Reducing, closing, or flipping side: realize P&L on closed portion.
  const closedQty = Math.min(Math.abs(prevQty), qty);
  const pnlPerUnit = prevQty > 0 ? fillPrice - prev.avgEntry : prev.avgEntry - fillPrice;
  const realizedPnl = prev.realizedPnl + closedQty * pnlPerUnit;
  if (Math.abs(nextQty) < EPS) {
    return { qty: 0, avgEntry: 0, realizedPnl };
  }
  const flipped = (prevQty > 0 && nextQty < 0) || (prevQty < 0 && nextQty > 0);
  return {
    qty: nextQty,
    avgEntry: flipped ? fillPrice : prev.avgEntry,
    realizedPnl,
  };
}

export function unrealizedPnl(pos: PaperPosition | undefined, markPrice: number | null): number {
  if (!pos || Math.abs(pos.qty) < EPS || markPrice === null || !Number.isFinite(markPrice)) {
    return 0;
  }
  return (markPrice - pos.avgEntry) * pos.qty;
}

export const paperTradeStore = {
  getState: (): PaperState => state,

  subscribe: (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  setEnabled: (enabled: boolean): void => {
    if (state.enabled === enabled) return;
    commit({ ...state, enabled });
  },

  toggleEnabled: (): void => {
    commit({ ...state, enabled: !state.enabled });
  },

  setOrderQty: (qty: number): void => {
    if (!Number.isFinite(qty) || qty <= 0) return;
    commit({ ...state, orderQty: Math.min(1e9, qty) });
  },

  placeLimit: (scope: string, side: PaperSide, price: number, qty = state.orderQty): void => {
    if (!scope || !Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) return;
    const scopeOrders = state.orders.filter((o) => o.scope === scope);
    if (scopeOrders.length >= MAX_ORDERS_PER_SCOPE) return;
    const order: PaperOrder = {
      id: `paper-${Date.now()}-${seq++}`,
      scope,
      side,
      price,
      qty,
      createdAt: Date.now(),
    };
    commit({ ...state, orders: [...state.orders, order] });
  },

  placeMarket: (scope: string, side: PaperSide, fillPrice: number, qty = state.orderQty): void => {
    if (!scope || !Number.isFinite(fillPrice) || fillPrice <= 0 || !Number.isFinite(qty) || qty <= 0) return;
    const nextPos = applyFillToPosition(state.positions[scope], side, qty, fillPrice);
    commit({
      ...state,
      positions: { ...state.positions, [scope]: nextPos },
    });
  },

  cancelOrder: (id: string): void => {
    const next = state.orders.filter((o) => o.id !== id);
    if (next.length === state.orders.length) return;
    commit({ ...state, orders: next });
  },

  cancelAllForScope: (scope: string): void => {
    const next = state.orders.filter((o) => o.scope !== scope);
    if (next.length === state.orders.length) return;
    commit({ ...state, orders: next });
  },

  flattenScope: (scope: string, fillPrice: number): void => {
    const pos = state.positions[scope];
    if (!pos || Math.abs(pos.qty) < EPS || !Number.isFinite(fillPrice) || fillPrice <= 0) return;
    const closeSide: PaperSide = pos.qty > 0 ? 'sell' : 'buy';
    const closed = applyFillToPosition(pos, closeSide, Math.abs(pos.qty), fillPrice);
    commit({
      ...state,
      orders: state.orders.filter((o) => o.scope !== scope),
      positions: { ...state.positions, [scope]: closed },
    });
  },

  resetScope: (scope: string): void => {
    const nextPositions = { ...state.positions };
    delete nextPositions[scope];
    commit({
      ...state,
      orders: state.orders.filter((o) => o.scope !== scope),
      positions: nextPositions,
    });
  },

  /** Match working limit orders for `scope` against the latest live BBO / print. */
  matchMarketTick: (
    scope: string,
    tick: { bidPx?: number | null; askPx?: number | null; lastPrice?: number | null },
  ): void => {
    if (!state.enabled || !scope) return;
    const working = state.orders.filter((o) => o.scope === scope);
    if (working.length === 0) return;
    const { bidPx, askPx, lastPrice } = tick;
    let pos = state.positions[scope];
    const remaining: PaperOrder[] = [];
    let filledAny = false;

    for (const order of state.orders) {
      if (order.scope !== scope) {
        remaining.push(order);
        continue;
      }
      const buyHit =
        order.side === 'buy'
        && ((askPx != null && Number.isFinite(askPx) && askPx > 0 && askPx <= order.price)
          || (lastPrice != null && Number.isFinite(lastPrice) && lastPrice > 0 && lastPrice <= order.price));
      const sellHit =
        order.side === 'sell'
        && ((bidPx != null && Number.isFinite(bidPx) && bidPx > 0 && bidPx >= order.price)
          || (lastPrice != null && Number.isFinite(lastPrice) && lastPrice > 0 && lastPrice >= order.price));
      if (buyHit || sellHit) {
        pos = applyFillToPosition(pos, order.side, order.qty, order.price);
        filledAny = true;
      } else {
        remaining.push(order);
      }
    }

    if (filledAny && pos) {
      commit({
        ...state,
        orders: remaining,
        positions: { ...state.positions, [scope]: pos },
      });
    }
  },

  /** Test helper to reset memory state cleanly. */
  _resetForTest: (): void => {
    state = { ...DEFAULT_STATE, orders: [], positions: {} };
    for (const fn of listeners) fn();
  },
};

export function usePaperTradeState(): PaperState {
  return useSyncExternalStore(paperTradeStore.subscribe, paperTradeStore.getState);
}
