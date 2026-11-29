"""Consolidated multi-exchange crypto order book (Multibook).

Aggregates live L2 order books, tick trades and liquidation markers across
multiple major crypto exchanges into one unified stream:

- ``multibook`` / ``multibook-perp``: Binance USD-M + Bybit Linear + OKX Swap +
  Hyperliquid Perp.
- ``multibook-spot``: Binance Spot + Coinbase + Bybit Spot + OKX Spot.

Each leg runs in its own supervised task with bounded reconnect backoff; if one
venue drops, the remaining live legs keep streaming and stale legs are evicted
from the merged book after ``STALE_LEG_NS`` so dead liquidity never lingers.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass

import numpy as np

from flowmap_server.config import Config
from flowmap_server.feeds.base import BookState, BoundedFeedQueue, DropCounters, Feed, FeedEvent
from flowmap_server.feeds.crypto_sink import BOOK_TOP_N
from flowmap_server.proto import events

__all__ = [
    "MULTIBOOK_MARKETS",
    "MULTIBOOK_SEGMENTS",
    "MULTIBOOK_SYMBOLS",
    "LegSpec",
    "MultiBookFeed",
    "aggregate_books",
    "is_multibook_market",
    "multibook_base",
    "multibook_legs",
    "primary_leg",
]

logger = logging.getLogger(__name__)

MULTIBOOK_SEGMENTS: tuple[str, ...] = ("perp", "spot")
MULTIBOOK_MARKETS: frozenset[str] = frozenset({"multibook", "multibook-perp", "multibook-spot"})
MULTIBOOK_SYMBOLS: tuple[str, ...] = (
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "XRPUSDT",
    "DOGEUSDT",
    "BNBUSDT",
    "ADAUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "SUIUSDT",
    "LTCUSDT",
    "AAVEUSDT",
    "UNIUSDT",
    "NEARUSDT",
    "OPUSDT",
    "ARBUSDT",
    "APTUSDT",
    "PEPEUSDT",
)

_STALE_LEG_NS = 15 * 1_000_000_000
_EMIT_INTERVAL_S = 0.05
_LEG_BACKOFF_INITIAL_S = 2.0
_LEG_BACKOFF_MAX_S = 45.0
_DEFAULT_EVENT_TIMEOUT_S = 45.0
_QUOTE_SUFFIXES: tuple[str, ...] = ("USDT", "USDC", "USD", "PERP")


@dataclass(frozen=True)
class LegSpec:
    """One constituent exchange leg of a Multibook instrument."""

    market: str
    symbol: str


def is_multibook_market(market: str) -> bool:
    """True when ``market`` addresses the consolidated crypto Multibook feed."""
    return market.strip().lower() in MULTIBOOK_MARKETS


def multibook_base(symbol: str) -> str:
    """Extract canonical base coin (e.g. ``BTCUSDT`` or ``BTC/USD`` -> ``BTC``)."""
    raw = symbol.strip().upper()
    if not raw:
        return raw
    if ":" in raw:
        raw = raw.split(":", 1)[0]
    if "/" in raw:
        raw = raw.split("/", 1)[0]
    if "-" in raw:
        raw = raw.split("-", 1)[0]
    for suffix in _QUOTE_SUFFIXES:
        if raw.endswith(suffix) and len(raw) > len(suffix) + 1:
            return raw[: -len(suffix)]
    return raw


def multibook_legs(market: str, symbol: str) -> tuple[LegSpec, ...]:
    """Return the constituent exchange legs for a Multibook market & symbol."""
    base = multibook_base(symbol)
    if not base:
        return ()
    kind = market.strip().lower()
    if kind == "multibook-spot":
        return (
            LegSpec("binance-spot", f"{base}USDT"),
            LegSpec("coinbase", f"{base}-USD"),
            LegSpec("bybit-spot", f"{base}USDT"),
            LegSpec("okx", f"{base}-USDT"),
        )
    return (
        LegSpec("binance-usdm", f"{base}USDT"),
        LegSpec("bybit-linear", f"{base}USDT"),
        LegSpec("okx", f"{base}-USDT-SWAP"),
        LegSpec("hyperliquid", base),
    )


def primary_leg(market: str, symbol: str) -> LegSpec:
    """Primary reference leg used for quote and historical backfill delegation."""
    base = multibook_base(symbol)
    if market.strip().lower() == "multibook-spot":
        return LegSpec("binance-spot", f"{base}USDT")
    return LegSpec("binance-usdm", f"{base}USDT")


def _price_key(price: float) -> int:
    return round(price * 1e8)


def aggregate_books(
    books: dict[str, BookState],
    *,
    ts_ns: int,
    top_n: int = BOOK_TOP_N,
    stale_ns: int = _STALE_LEG_NS,
) -> tuple[BookState | None, events.BBO | None, list[str]]:
    """Merge non-stale per-venue L2 books into one consolidated ``BookState``.

    Returns ``(book, bbo, active_venues)``. Identical prices sum resting sizes;
    results are sorted best-first and capped at ``top_n`` levels per side.
    """
    bid_totals: dict[int, float] = {}
    ask_totals: dict[int, float] = {}
    active: list[str] = []

    for venue, book in books.items():
        if ts_ns - book.ts_ns > stale_ns:
            continue
        has_levels = False
        for px, sz in zip(book.bid_px, book.bid_sz, strict=False):
            p, s = float(px), float(sz)
            if math.isfinite(p) and p > 0 and math.isfinite(s) and s > 0:
                k = _price_key(p)
                bid_totals[k] = bid_totals.get(k, 0.0) + s
                has_levels = True
        for px, sz in zip(book.ask_px, book.ask_sz, strict=False):
            p, s = float(px), float(sz)
            if math.isfinite(p) and p > 0 and math.isfinite(s) and s > 0:
                k = _price_key(p)
                ask_totals[k] = ask_totals.get(k, 0.0) + s
                has_levels = True
        if has_levels:
            active.append(venue)

    if not bid_totals and not ask_totals:
        return None, None, []

    sorted_bids = sorted(bid_totals.items(), key=lambda kv: kv[0], reverse=True)[:top_n]
    sorted_asks = sorted(ask_totals.items(), key=lambda kv: kv[0])[:top_n]

    bid_px = np.asarray([k / 1e8 for k, _ in sorted_bids], dtype=np.float64)
    bid_sz = np.asarray([s for _, s in sorted_bids], dtype=np.float64)
    ask_px = np.asarray([k / 1e8 for k, _ in sorted_asks], dtype=np.float64)
    ask_sz = np.asarray([s for _, s in sorted_asks], dtype=np.float64)

    merged = BookState(
        ts_ns=ts_ns,
        bid_px=bid_px,
        bid_sz=bid_sz,
        ask_px=ask_px,
        ask_sz=ask_sz,
    )
    bbo: events.BBO | None = None
    if len(bid_px) and len(ask_px):
        # Cross-exchange BBO can momentarily overlap by a few bps; report
        # non-crossed inside quote using best ask >= best bid if available.
        best_bid = float(bid_px[0])
        best_bid_sz = float(bid_sz[0])
        ask_idx = int(np.searchsorted(ask_px, best_bid, side="left"))
        if ask_idx < len(ask_px):
            bbo = events.BBO(
                ts_ns=ts_ns,
                bid_px=best_bid,
                bid_sz=best_bid_sz,
                ask_px=float(ask_px[ask_idx]),
                ask_sz=float(ask_sz[ask_idx]),
            )
    return merged, bbo, sorted(active)


def _default_leg_factory(leg: LegSpec, cfg: Config, stats: DropCounters | None) -> Feed:
    from flowmap_server.feeds.crypto import CryptoFeed, split_market
    from flowmap_server.feeds.hyperliquid import HyperliquidFeed, is_hyperliquid_market

    if is_hyperliquid_market(leg.market):
        return HyperliquidFeed(leg.symbol, cfg, market=leg.market, stats=stats)
    exchange, segment = split_market(leg.market)
    return CryptoFeed(
        exchange=exchange,
        symbol=leg.symbol,
        market=segment,
        cfg=cfg,
        stats=stats,
    )


class MultiBookFeed:
    """Consolidated multi-exchange L2 order-book, tick-tape and liquidation feed."""

    restart_on_eof: bool = True

    def __init__(
        self,
        symbol: str,
        cfg: Config,
        *,
        market: str = "multibook-perp",
        stats: DropCounters | None = None,
        leg_factory: Callable[[LegSpec], Feed] | None = None,
        emit_interval_s: float = _EMIT_INTERVAL_S,
        event_timeout_s: float = _DEFAULT_EVENT_TIMEOUT_S,
    ) -> None:
        norm_market = market.strip().lower()
        self.market = "multibook-perp" if norm_market == "multibook" else norm_market
        self.symbol = symbol.strip().upper()
        self._cfg = cfg
        self._stats = stats
        self._legs = multibook_legs(self.market, self.symbol)
        self._leg_factory = leg_factory or (lambda leg: _default_leg_factory(leg, cfg, stats))
        self._emit_interval_s = float(emit_interval_s)
        self._event_timeout_s = float(event_timeout_s)
        self.preferred_tick: float | None = None
        self.price_adaptive_tick: bool = True
        self.native: bool = True
        is_perp = self.market != "multibook-spot"
        markers = ["liquidation", "gap"] if is_perp else ["gap"]
        self.capability: dict[str, object] = {
            "depth": "L2",
            "tape": "tick",
            "trade_side": "exchange",
            "cvd": "exchange",
            "markers": markers,
            "book_top_n": min(self._cfg.book_top_n, BOOK_TOP_N),
            "aggregated": True,
            "venues": [leg.market for leg in self._legs],
            "active_venues": [],
            "endpoint_id": "multibook-consolidated",
            "wire_format": "json",
            "coverage": {"kind": "visible_l2"},
        }

    async def prepare(self) -> None:
        """Resolve reference tick from the primary leg without failing on network errors."""
        if not self._legs:
            return
        from flowmap_server.data.venues import venue_price_tick

        ref = primary_leg(self.market, self.symbol)
        try:
            self.preferred_tick = await venue_price_tick(ref.market, ref.symbol)
        except Exception:
            self.preferred_tick = None

    async def events(self) -> AsyncIterator[FeedEvent]:
        if not self._legs:
            raise ValueError(f"multibook cannot resolve legs for symbol {self.symbol!r}")

        queue: BoundedFeedQueue[FeedEvent] = BoundedFeedQueue(
            on_drop=self._stats.inc_feed_drops if self._stats is not None else None,
            on_marker_drop=getattr(self._stats, "inc_markers_dropped", None),
        )
        leg_books: dict[str, BookState] = {}
        dirty = asyncio.Event()
        top_n = min(self._cfg.book_top_n, BOOK_TOP_N)

        async def _run_leg(leg: LegSpec) -> None:
            backoff = _LEG_BACKOFF_INITIAL_S
            while True:
                feed = self._leg_factory(leg)
                try:
                    prep = getattr(feed, "prepare", None)
                    if callable(prep):
                        await prep()
                    async for ev in feed.events():
                        backoff = _LEG_BACKOFF_INITIAL_S
                        if isinstance(ev, BookState):
                            leg_books[leg.market] = ev
                            dirty.set()
                        elif isinstance(ev, events.Trade):
                            queue.put_nowait(ev)
                        elif isinstance(ev, events.Marker) and ev.kind == "liquidation":
                            queue.put_nowait(ev)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.debug(
                        "multibook leg %s:%s stopped (%s); retrying in %.1fs",
                        leg.market,
                        leg.symbol,
                        exc,
                        backoff,
                    )
                leg_books.pop(leg.market, None)
                dirty.set()
                await asyncio.sleep(backoff)
                backoff = min(_LEG_BACKOFF_MAX_S, backoff * 2.0)

        async def _coalesce_books() -> None:
            while True:
                await dirty.wait()
                dirty.clear()
                now_ns = max((b.ts_ns for b in leg_books.values()), default=time.time_ns())
                merged, bbo, active = aggregate_books(leg_books, ts_ns=now_ns, top_n=top_n)
                self.capability["active_venues"] = active
                if merged is not None:
                    queue.put_nowait(merged)
                if bbo is not None:
                    queue.put_nowait(bbo)
                if self._emit_interval_s > 0:
                    await asyncio.sleep(self._emit_interval_s)

        tasks = [
            asyncio.create_task(_run_leg(leg), name=f"multibook-leg-{leg.market}:{leg.symbol}")
            for leg in self._legs
        ]
        tasks.append(
            asyncio.create_task(_coalesce_books(), name=f"multibook-merge-{self.symbol}")
        )
        try:
            while True:
                try:
                    async with asyncio.timeout(self._event_timeout_s):
                        ev = await queue.get()
                except TimeoutError as exc:
                    raise TimeoutError(
                        f"no multibook events for {self._event_timeout_s:g}s "
                        f"({self.market}:{self.symbol})"
                    ) from exc
                yield ev
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with contextlib.suppress(asyncio.CancelledError):
                    await task
