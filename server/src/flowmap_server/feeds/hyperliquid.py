"""Native keyless Hyperliquid L2 order-book and trade feed.

Hyperliquid publishes an unauthenticated public WebSocket stream at
``wss://api.hyperliquid.xyz/ws`` with ``l2Book`` snapshots (up to 20 levels per
side at exchange precision) and ``trades`` ticks with exchange-reported
aggressor side (``"B"`` buy, ``"A"`` sell).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import ssl
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

import aiohttp
import certifi
import numpy as np

from flowmap_server.config import Config
from flowmap_server.feeds.base import (
    BookState,
    BoundedFeedQueue,
    DropCounters,
    FeedEvent,
    ts_ns_sane,
)
from flowmap_server.proto import events

__all__ = [
    "HYPERLIQUID_BOOK_LEVELS",
    "HYPERLIQUID_FALLBACK_SYMBOLS",
    "HYPERLIQUID_MARKETS",
    "HyperliquidFeed",
    "fetch_hyperliquid_symbols",
    "hyperliquid_coin",
    "is_hyperliquid_market",
    "parse_l2_book",
    "parse_trades",
]

logger = logging.getLogger(__name__)

HYPERLIQUID_WS_URL = "wss://api.hyperliquid.xyz/ws"
HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info"
HYPERLIQUID_MARKETS: frozenset[str] = frozenset({"hyperliquid", "hyperliquid-perp"})
HYPERLIQUID_BOOK_LEVELS = 20
_PING_INTERVAL_S = 25.0
_CONNECT_TIMEOUT_S = 15.0
_DEFAULT_EVENT_TIMEOUT_S = 45.0
_META_TTL_S = 300.0

HYPERLIQUID_FALLBACK_SYMBOLS: tuple[str, ...] = (
    "BTC",
    "ETH",
    "SOL",
    "HYPE",
    "XRP",
    "DOGE",
    "SUI",
    "AVAX",
    "LINK",
    "ARB",
    "OP",
    "AAVE",
    "ADA",
    "LTC",
    "UNI",
    "NEAR",
    "APT",
    "WIF",
    "PEPE",
    "PENGU",
)

_QUOTE_SUFFIXES: tuple[str, ...] = ("USDT", "USDC", "USD", "PERP")
_meta_cache: tuple[float, list[str]] | None = None


def is_hyperliquid_market(market: str) -> bool:
    """True when ``market`` addresses the native Hyperliquid L2 feed."""
    return market.strip().lower() in HYPERLIQUID_MARKETS


def hyperliquid_coin(symbol: str) -> str:
    """Normalize a user-entered symbol (``BTC``, ``BTCUSDT``, ``BTC/USDC:USDC``)
    into the bare Hyperliquid perp coin name (``BTC``)."""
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


def _finite_pos(raw: Any) -> float | None:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) and val > 0 else None


def _ms_to_ns(raw: Any) -> int:
    now_ns = time.time_ns()
    try:
        ms = int(raw)
        ts_ns = ms * 1_000_000
        if ts_ns_sane(ts_ns, now_ns=now_ns):
            return ts_ns
    except (TypeError, ValueError):
        pass
    return now_ns


def parse_l2_book(
    payload: dict[str, Any], *, expected_coin: str | None = None
) -> tuple[BookState, events.BBO | None] | None:
    """Parse a Hyperliquid ``l2Book`` WS message into ``(BookState, BBO)``."""
    if payload.get("channel") != "l2Book":
        return None
    data = payload.get("data")
    if not isinstance(data, dict):
        return None
    coin = str(data.get("coin", "")).upper()
    if expected_coin and coin and coin != expected_coin.upper():
        return None
    levels = data.get("levels")
    if not isinstance(levels, list) or len(levels) < 2:
        return None
    raw_bids, raw_asks = levels[0], levels[1]
    if not isinstance(raw_bids, list) or not isinstance(raw_asks, list):
        return None

    bid_rows: list[tuple[float, float]] = []
    ask_rows: list[tuple[float, float]] = []
    for entry in raw_bids:
        if isinstance(entry, dict):
            px = _finite_pos(entry.get("px"))
            sz = _finite_pos(entry.get("sz"))
            if px is not None and sz is not None:
                bid_rows.append((px, sz))
    for entry in raw_asks:
        if isinstance(entry, dict):
            px = _finite_pos(entry.get("px"))
            sz = _finite_pos(entry.get("sz"))
            if px is not None and sz is not None:
                ask_rows.append((px, sz))
    if not bid_rows and not ask_rows:
        return None

    bid_rows.sort(key=lambda pair: pair[0], reverse=True)
    ask_rows.sort(key=lambda pair: pair[0])
    ts_ns = _ms_to_ns(data.get("time"))
    bid_px = np.asarray([p for p, _ in bid_rows], dtype=np.float64)
    bid_sz = np.asarray([s for _, s in bid_rows], dtype=np.float64)
    ask_px = np.asarray([p for p, _ in ask_rows], dtype=np.float64)
    ask_sz = np.asarray([s for _, s in ask_rows], dtype=np.float64)
    book = BookState(
        ts_ns=ts_ns,
        bid_px=bid_px,
        bid_sz=bid_sz,
        ask_px=ask_px,
        ask_sz=ask_sz,
    )
    bbo: events.BBO | None = None
    if len(bid_px) and len(ask_px) and ask_px[0] >= bid_px[0] > 0:
        bbo = events.BBO(
            ts_ns=ts_ns,
            bid_px=float(bid_px[0]),
            bid_sz=float(bid_sz[0]),
            ask_px=float(ask_px[0]),
            ask_sz=float(ask_sz[0]),
        )
    return book, bbo


def parse_trades(
    payload: dict[str, Any], *, expected_coin: str | None = None
) -> list[events.Trade]:
    """Parse a Hyperliquid ``trades`` WS message into canonical ``Trade`` events."""
    if payload.get("channel") != "trades":
        return []
    data = payload.get("data")
    if not isinstance(data, list):
        return []
    wanted = expected_coin.upper() if expected_coin else None
    out: list[events.Trade] = []
    for row in data:
        if not isinstance(row, dict):
            continue
        coin = str(row.get("coin", "")).upper()
        if wanted and coin and coin != wanted:
            continue
        price = _finite_pos(row.get("px"))
        size = _finite_pos(row.get("sz"))
        if price is None or size is None:
            continue
        ts_ns = _ms_to_ns(row.get("time"))
        raw_side = str(row.get("side", "")).strip().upper()
        if raw_side == "B":
            side = events.SIDE_BUY
            side_src = events.SIDE_SRC_EXCHANGE
        elif raw_side == "A":
            side = events.SIDE_SELL
            side_src = events.SIDE_SRC_EXCHANGE
        else:
            side = events.SIDE_UNKNOWN
            side_src = events.SIDE_SRC_NA
        out.append(
            events.Trade(
                ts_ns=ts_ns,
                price=price,
                size=size,
                side=side,
                side_src=side_src,
                venue="hyperliquid",
            )
        )
    return out


async def fetch_hyperliquid_symbols(*, timeout_s: float = 8.0) -> list[str]:
    """Return active Hyperliquid perp coins, cached in memory with static fallback."""
    global _meta_cache
    now = time.monotonic()
    if _meta_cache is not None and now - _meta_cache[0] < _META_TTL_S:
        return list(_meta_cache[1])
    ssl_ctx = ssl.create_default_context(cafile=certifi.where())
    timeout = aiohttp.ClientTimeout(total=timeout_s)
    try:
        async with aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(ssl=ssl_ctx), timeout=timeout
        ) as session:
            async with session.post(HYPERLIQUID_INFO_URL, json={"type": "meta"}) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"hyperliquid meta HTTP {resp.status}")
                body = await resp.json()
        universe = body.get("universe") if isinstance(body, dict) else None
        if isinstance(universe, list):
            coins = [
                str(item["name"]).upper()
                for item in universe
                if isinstance(item, dict)
                and isinstance(item.get("name"), str)
                and not item.get("isDelisted")
            ]
            if coins:
                _meta_cache = (now, coins)
                return list(coins)
    except Exception as exc:
        logger.debug("hyperliquid meta fetch failed (%s); using fallback list", exc)
    return list(HYPERLIQUID_FALLBACK_SYMBOLS)


class _FeedEnd:
    __slots__ = ("exc",)

    def __init__(self, exc: BaseException | None) -> None:
        self.exc = exc


async def _heartbeat(ws: aiohttp.ClientWebSocketResponse) -> None:
    while not ws.closed:
        await asyncio.sleep(_PING_INTERVAL_S)
        if ws.closed:
            return
        await ws.send_json({"method": "ping"})


class HyperliquidFeed:
    """Native keyless Hyperliquid L2 order-book and tick-tape feed."""

    restart_on_eof: bool = True

    def __init__(
        self,
        symbol: str,
        cfg: Config,
        *,
        market: str = "hyperliquid",
        stats: DropCounters | None = None,
        stream_fn: Callable[[str, Callable[[FeedEvent], None]], Any] | None = None,
        event_timeout_s: float = _DEFAULT_EVENT_TIMEOUT_S,
    ) -> None:
        self.market = market.strip().lower() or "hyperliquid"
        self.symbol = symbol.strip().upper()
        self.coin = hyperliquid_coin(self.symbol)
        self._cfg = cfg
        self._stats = stats
        self._stream_fn = stream_fn
        self._event_timeout_s = float(event_timeout_s)
        self.preferred_tick: float | None = None
        self.price_adaptive_tick: bool = True
        self.native: bool = True
        self.capability: dict[str, object] = {
            "depth": "L2",
            "tape": "tick",
            "trade_side": "exchange",
            "cvd": "exchange",
            "markers": ["gap"],
            "book_top_n": HYPERLIQUID_BOOK_LEVELS,
            "endpoint_id": "hyperliquid-public",
            "wire_format": "json",
            "coverage": {"kind": "visible_l2"},
        }

    async def prepare(self) -> None:
        """Normalize coin symbol (network-free)."""
        self.coin = hyperliquid_coin(self.symbol)

    async def _run_live_ws(self, coin: str, emit: Callable[[FeedEvent], None]) -> None:
        ssl_ctx = ssl.create_default_context(cafile=certifi.where())
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=_CONNECT_TIMEOUT_S)
        async with aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(ssl=ssl_ctx), timeout=timeout
        ) as session:
            async with session.ws_connect(HYPERLIQUID_WS_URL, heartbeat=None) as ws:
                await ws.send_json(
                    {"method": "subscribe", "subscription": {"type": "l2Book", "coin": coin}}
                )
                await ws.send_json(
                    {"method": "subscribe", "subscription": {"type": "trades", "coin": coin}}
                )
                ping_task = asyncio.create_task(_heartbeat(ws))
                try:
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            if msg.type in {
                                aiohttp.WSMsgType.CLOSED,
                                aiohttp.WSMsgType.ERROR,
                            }:
                                break
                            continue
                        try:
                            parsed = json.loads(msg.data)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(parsed, dict):
                            continue
                        channel = parsed.get("channel")
                        if channel == "l2Book":
                            res = parse_l2_book(parsed, expected_coin=coin)
                            if res is not None:
                                book, bbo = res
                                emit(book)
                                if bbo is not None:
                                    emit(bbo)
                        elif channel == "trades":
                            for trade in parse_trades(parsed, expected_coin=coin):
                                emit(trade)
                finally:
                    ping_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await ping_task

    async def events(self) -> AsyncIterator[FeedEvent]:
        queue: BoundedFeedQueue[FeedEvent | _FeedEnd] = BoundedFeedQueue(
            on_drop=self._stats.inc_feed_drops if self._stats is not None else None,
            on_marker_drop=getattr(self._stats, "inc_markers_dropped", None),
        )

        async def _drive() -> None:
            try:
                if self._stream_fn is not None:
                    await self._stream_fn(self.coin, queue.put_nowait)
                else:
                    await self._run_live_ws(self.coin, queue.put_nowait)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                queue.put_nowait(_FeedEnd(exc))
            else:
                queue.put_nowait(_FeedEnd(None))

        runner = asyncio.create_task(_drive(), name=f"hyperliquid-feed-{self.coin}")
        try:
            while True:
                try:
                    async with asyncio.timeout(self._event_timeout_s):
                        ev = await queue.get()
                except TimeoutError as exc:
                    raise TimeoutError(
                        f"no hyperliquid feed events for {self._event_timeout_s:g}s ({self.coin})"
                    ) from exc
                if isinstance(ev, _FeedEnd):
                    if ev.exc is not None:
                        raise ev.exc
                    return
                yield ev
        finally:
            runner.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await runner
