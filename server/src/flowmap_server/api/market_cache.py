"""TTL-cached market data behind an injectable network seam.

The REST discovery handlers (``/api/movers``, ``/api/quote``) reach providers
only through this TTL cache, which debounces per-keystroke traffic so typing in
the search box cannot hammer Yahoo or the exchange REST. Providers are injected as async seams
(``quote_fn`` / ``movers_fn``), so pytest feeds canned data and never touches the
network; the production seams (:func:`default_quote_fn` / :func:`default_movers_fn`)
are imported lazily and wired in :func:`~flowmap_server.api.app.create_app`.

Semantics:

- **TTL + debounce.** A read returns the cached value while it is younger than
  ``ttl_ns`` (an injectable monotonic clock). On a stale/absent entry the fetch
  runs under a per-key ``asyncio.Lock``, so concurrent identical reads collapse
  into ONE provider call.
- **Never raise, never lie.** A provider error returns the last good value
  flagged ``stale=True`` (``reachable=False``); with nothing cached it returns an
  explicit empty ``price=None`` / ``reachable=False`` quote. Display-only data —
  a stale or market-closed equity value is surfaced as ``stale``, never as a live
  print.
- **Background prewarm.** :meth:`run_background` periodically refreshes
  both markets concurrently so the first UI read is warm. Production movers
  fetch through the same quote cache, warming each symbol as it finishes;
  ``create_app``'s lifespan starts it
  for the production cache and cancels it on shutdown, and httpx's
  ASGITransport does not run lifespan events, so plain-ASGI tests never spin
  it up.
- **Optional stale-while-revalidate.** Production quote reads immediately
  return usable expired observations with their original timestamps while
  one bounded refresh runs. ``wait_for_refresh`` makes movers prewarm await
  the fresh shared fetch. :meth:`aclose` drains owned background tasks.
- **Finite catalog preparation.** Production starts a separate one-pass,
  two-worker warmup for every bundled symbol. Pure revisioned snapshots let
  clients receive each observation without starting per-row network reads.
"""

from __future__ import annotations

import asyncio
import datetime
import logging
import math
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence

import msgspec
from crocodile.core.schema.records import OHLCV
from crocodile.core.scheduler.calendar import USMarketCalendar

from flowmap_server.feeds._yahoo import UnknownSymbolError, YahooUnavailableError, session_reference_close

__all__ = [
    "QuoteData",
    "MarketDataCache",
    "quote_to_json",
    "mover_to_json",
    "default_quote_fn",
    "default_movers_fn",
]

logger = logging.getLogger(__name__)

DEFAULT_TTL_NS = 15 * 10**9  # 15 s: fresh enough for a mover strip, cheap on providers
# A symbol whose FIRST fetch failed (nothing cached) is not re-requested for
# this long, so hovering a dead or delisted symbol cannot hit the provider on
# every read. Shorter than the success TTL: a transient outage recovers fast.
NEGATIVE_TTL_NS = 30 * 10**9
# Bound on cached entries (quotes AND movers lists) so a long-lived server
# that browses thousands of distinct symbols cannot grow the dicts forever.
# 512 quotes ~ far more than any real browsing session touches; eviction is
# least-recently-STORED-first (see MarketDataCache._evict).
DEFAULT_MAX_ENTRIES = 512
SPARK_MAX = 64  # cap sparkline points on the wire
# Wall-clock deadline for ONE movers candidate sweep. The sweep is
# bounded (~40-100 quotes) but gathered concurrently with no deadline of its
# own, so one hung provider used to hold the whole endpoint. Past the deadline
# whatever ranked already — partial results, honestly — is served.
MOVERS_DEADLINE_S = 15.0
EQUITY_MOVERS_CONCURRENCY = 4
CRYPTO_MOVERS_CONCURRENCY = 4
# The movers cache always fetches this many rows (the same clamp /api/movers
# enforces) and slices per caller: caching the FIRST caller's limit poisoned
# a later, larger request for a whole TTL.
_MOVERS_MAX = 100
_PREVIEW_QUOTE_TIMEOUT_S = 15.0

QuoteFn = Callable[[str, str], Awaitable["QuoteData"]]
MoversFn = Callable[[str, int], Awaitable[list["QuoteData"]]]
Clock = Callable[[], int]


def _cache_symbol(market: str, symbol: str) -> str:
    """The spelling a symbol is cached and fetched under.

    Crypto and US tickers are case-insensitive and stored upper-case. A world-exchange local
    symbol keeps the exchange's own case: Cboe Europe's ``RRl`` and ``RRL`` are not one symbol.
    So does an asset market's symbol, which is the scanner's own spelling.
    """
    from flowmap_server.feeds.equity import EQUITY_MARKETS, is_equity_market

    listed = is_equity_market(market) and market not in EQUITY_MARKETS
    if listed:
        return symbol
    # Bitfinex pairs use a leading lowercase 't' prefix (e.g. tBTCUSD).
    if market.startswith("bitfinex") and len(symbol) > 1 and symbol[0] == "t" and symbol[1].isupper():
        return "t" + symbol[1:].upper()
    return symbol.upper()


class QuoteData(msgspec.Struct):
    """A display-only price snapshot for one symbol.

    ``price``/``change_pct`` are ``None`` when unavailable (unreachable, or no
    data). ``as_of_ns`` is wall-clock UTC ns of the freshest datum. ``stale`` is
    True for market-closed / last-good-on-error data; ``reachable`` is False when
    the provider could not be reached at all.
    """

    market: str
    symbol: str
    price: float | None = None
    change_pct: float | None = None
    spark: list[float] = msgspec.field(default_factory=list)
    as_of_ns: int = 0
    stale: bool = False
    reachable: bool = True


def quote_to_json(q: QuoteData) -> dict[str, object]:
    """``/api/quote`` shape (camelCase; includes ``reachable``)."""
    return {
        "market": q.market,
        "symbol": q.symbol,
        "price": q.price,
        "changePct": q.change_pct,
        "spark": list(q.spark[:SPARK_MAX]),
        "asOf": int(q.as_of_ns),
        "stale": bool(q.stale),
        "reachable": bool(q.reachable),
    }


def mover_to_json(q: QuoteData) -> dict[str, object]:
    """``/api/movers`` shape (camelCase; no ``reachable`` — a listed mover is by
    definition one we reached)."""
    return {
        "market": q.market,
        "symbol": q.symbol,
        "price": q.price,
        "changePct": q.change_pct,
        "spark": list(q.spark[:SPARK_MAX]),
        "asOf": int(q.as_of_ns),
        "stale": bool(q.stale),
    }


class MarketDataCache:
    """TTL cache over injectable quote/movers provider seams."""

    def __init__(
        self,
        *,
        quote_fn: QuoteFn,
        movers_fn: MoversFn,
        ttl_ns: int = DEFAULT_TTL_NS,
        max_entries: int = DEFAULT_MAX_ENTRIES,
        clock: Clock = time.monotonic_ns,
        wall_clock: Clock = time.time_ns,
        stale_while_revalidate: bool = False,
        max_quote_refreshes: int = 8,
        quote_refresh_timeout_s: float = 15.0,
        preview_catalog: Sequence[tuple[str, str]] = (),
    ) -> None:
        self._quote_fn = quote_fn
        self._movers_fn = movers_fn
        self._ttl_ns = ttl_ns
        self._max_entries = max(1, int(max_entries))
        self._clock = clock
        self._wall = wall_clock
        self._quotes: dict[tuple[str, str], tuple[int, QuoteData]] = {}
        self._quote_locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._movers: dict[str, tuple[int, list[QuoteData]]] = {}
        self._movers_locks: dict[str, asyncio.Lock] = {}
        self._stale_while_revalidate = stale_while_revalidate
        self._max_quote_refreshes = max(1, int(max_quote_refreshes))
        self._quote_refresh_timeout_s = max(0.01, float(quote_refresh_timeout_s))
        self._quote_refreshes: dict[tuple[str, str], asyncio.Task] = {}
        self._closed = False
        self._preview_catalog = tuple(
            dict.fromkeys((market, _cache_symbol(market, symbol)) for market, symbol in preview_catalog)
        )
        self._preview_completed: set[tuple[str, str]] = set()
        self._preview_started = False
        self._preview_warming = bool(self._preview_catalog)
        self._preview_task: asyncio.Task | None = None
        self._preview_generation = uuid.uuid4().hex
        self._quote_revision = 0
        self._quote_revisions: dict[tuple[str, str], int] = {}
        # Monotonic clock of the last failed FIRST fetch per key (negative cache).
        self._failures: dict[tuple[str, str], int] = {}

    # -- quotes ----------------------------------------------------------------

    async def quote(self, market: str, symbol: str, *, wait_for_refresh: bool = False) -> QuoteData:
        key = (market, _cache_symbol(market, symbol))
        cached = self._quotes.get(key)
        if cached is not None and self._fresh(cached[0]):
            return cached[1]
        if self._closed:
            return self._fallback_quote(market, key[1], cached)
        if (
            self._stale_while_revalidate and not wait_for_refresh
            and cached is not None and self._usable_quote(cached[1])
        ):
            self._refresh_quote_later(key)
            # Keep the real provider timestamp and its last known reachability.
            return msgspec.structs.replace(cached[1], stale=True)
        return await self._fetch_quote(key)

    @staticmethod
    def _usable_quote(quote: QuoteData) -> bool:
        return quote.price is not None and math.isfinite(quote.price) and quote.price > 0.0

    def _refresh_quote_later(self, key: tuple[str, str]) -> None:
        if self._closed or key in self._quote_refreshes or len(self._quote_refreshes) >= self._max_quote_refreshes:
            return

        async def refresh() -> None:
            try:
                async with asyncio.timeout(self._quote_refresh_timeout_s):
                    await self._fetch_quote(key)
            except TimeoutError:
                cached = self._quotes.get(key)
                if cached is not None:
                    self._store_quote(key, self._fallback_quote(*key, cached))
            finally:
                self._quote_refreshes.pop(key, None)

        task = asyncio.create_task(refresh(), name=f"quote-refresh:{key[0]}:{key[1]}")
        self._quote_refreshes[key] = task
        task.add_done_callback(lambda done: None if done.cancelled() else done.exception())

    async def _fetch_quote(self, key: tuple[str, str]) -> QuoteData:
        market, symbol = key
        lock = self._quote_locks.setdefault(key, asyncio.Lock())
        try:
            async with lock:
                cached = self._quotes.get(key)
                if cached is not None and self._fresh(cached[0]):
                    return cached[1]
                if cached is None and self._recent_failure(key):
                    # The last first-fetch for this key failed moments ago:
                    # answer the explicit empty quote without a provider call.
                    return self._fallback_quote(market, symbol, None)
                try:
                    q = await self._quote_fn(market, _cache_symbol(market, symbol))
                except Exception:  # never raise into the handler
                    logger.debug("quote fetch failed for %s:%s", market, symbol, exc_info=True)
                    fallback = self._fallback_quote(market, symbol, cached)
                    if cached is None:
                        self._record_failure(key)
                    elif self._stale_while_revalidate:
                        # A failed refresh has its own TTL, avoiding a new
                        # request on every hover while preserving useful data.
                        self._store_quote(key, fallback)
                    return fallback
                if (
                    self._stale_while_revalidate and cached is not None
                    and self._usable_quote(cached[1]) and not self._usable_quote(q)
                ):
                    q = msgspec.structs.replace(cached[1], stale=True, reachable=q.reachable)
                self._store_quote(key, q)
                return q
        finally:
            # AFTER the async with released the lock (and any waiters that
            # grabbed it have either finished or are holding it) — pruning
            # INSIDE the block never worked: locked() was always True while
            # the caller still held it.
            self._release_lock(self._quote_locks, key, lock)

    def _evict(self, store: dict) -> None:
        """Bound a cache store: drop the LEAST-RECENTLY-STORED entries first.

        Every store re-inserts its key at the back (see :meth:`_store_quote`),
        so dict order is store recency and a symbol refreshed every TTL is never
        the first candidate while colder symbols remain. Only successful
        inserts pay this cost — error fallbacks never grow the store.
        """
        while len(store) > self._max_entries:
            key = next(iter(store))
            store.pop(key)
            if store is self._quotes:
                self._quote_revisions.pop(key, None)

    def _store_quote(self, key: tuple[str, str], quote: QuoteData) -> None:
        # Pop before inserting: a plain assignment would keep the key's old
        # position, so a hot symbol refreshed in place stayed first in line for
        # eviction.
        self._quotes.pop(key, None)
        self._quotes[key] = (self._clock(), quote)
        self._quote_revision += 1
        self._quote_revisions[key] = self._quote_revision
        self._failures.pop(key, None)
        over_cap = len(self._quotes) > self._max_entries
        self._evict(self._quotes)
        if over_cap:
            # Incremental preview clients still hold the evicted keys, and an
            # upsert-only delta can never remove them. A new generation makes
            # every client take a full reset.
            self._preview_generation = uuid.uuid4().hex

    def _recent_failure(self, key: tuple[str, str]) -> bool:
        at = self._failures.get(key)
        return at is not None and self._clock() - at < NEGATIVE_TTL_NS

    def _record_failure(self, key: tuple[str, str]) -> None:
        self._failures.pop(key, None)
        self._failures[key] = self._clock()
        self._evict(self._failures)

    def preview_snapshot(self, after: int = 0, generation: str | None = None) -> dict[str, object]:
        """Pure bounded cache read: no provider calls, refreshes or awaited work.

        Each retained key carries only its newest revision. A different process
        generation (or a cursor ahead of this cache) requests a full reset.
        """
        revision = self._quote_revision
        full = after <= 0 or after > revision or (generation is not None and generation != self._preview_generation)
        quotes = []
        for key, (stored_at, quote) in self._quotes.items():
            if full or self._quote_revisions.get(key, 0) > after:
                display = quote if self._fresh(stored_at) else msgspec.structs.replace(quote, stale=True)
                quotes.append(quote_to_json(display))
        ready = sum(
            1 for key in self._preview_catalog
            if key in self._quotes and self._usable_quote(self._quotes[key][1])
            and sum(math.isfinite(value) and value > 0 for value in self._quotes[key][1].spark) >= 2
        )
        return {
            "quotes": quotes, "revision": revision, "generation": self._preview_generation,
            "warming": self._preview_warming, "total": len(self._preview_catalog),
            "completed": len(self._preview_completed), "ready": ready,
        }

    @staticmethod
    def _release_lock(locks: dict, key, lock: asyncio.Lock) -> None:
        """Drop a single-flight lock once it is free and no longer mapped.

        Called AFTER the ``async with`` releases the lock: if another request
        has already grabbed (or is waiting on) this exact object, ``locked()``
        keeps the entry; otherwise the key is pruned so the dicts do not grow
        with every symbol ever browsed over a long server lifetime.

        A queued waiter resumption window exists where ``locked()`` is False
        while ``_waiters`` is non-empty: pruning then would let a third
        caller create a NEW lock and run a duplicate fetch. Keep the mapping
        whenever waiters are queued; the eventual holder prunes after release."""
        if getattr(lock, "_waiters", None):
            return
        if not lock.locked() and locks.get(key) is lock:
            locks.pop(key, None)

    def _fallback_quote(
        self, market: str, symbol: str, cached: tuple[int, QuoteData] | None
    ) -> QuoteData:
        if cached is not None:
            prev = cached[1]
            return msgspec.structs.replace(prev, stale=True, reachable=False)
        return QuoteData(
            market=market,
            symbol=symbol,
            price=None,
            change_pct=None,
            spark=[],
            as_of_ns=self._wall(),
            stale=True,
            reachable=False,
        )

    # -- movers ----------------------------------------------------------------

    async def movers(self, market: str, limit: int) -> list[QuoteData]:
        """Ranked movers for *market*, sliced to *limit* (and hard-bounded by
        ``_MOVERS_MAX``). The cache always holds a fixed-max fetch, so a small
        first request can never shrink a later larger one."""
        take = max(0, min(int(limit), _MOVERS_MAX))
        cached = self._movers.get(market)
        if cached is not None and self._fresh(cached[0]):
            return cached[1][:take]
        lock = self._movers_locks.setdefault(market, asyncio.Lock())
        try:
            async with lock:
                cached = self._movers.get(market)
                if cached is not None and self._fresh(cached[0]):
                    return cached[1][:take]
                try:
                    ranked = await self._movers_fn(market, _MOVERS_MAX)
                except Exception:  # never raise into the handler
                    logger.debug("movers fetch failed for %s", market, exc_info=True)
                    return cached[1][:take] if cached is not None else []
                self._movers[market] = (self._clock(), ranked)
                self._evict(self._movers)
                return ranked[:take]
        finally:
            # Prune run AFTER the async with released the lock.
            self._release_lock(self._movers_locks, market, lock)

    # -- background prewarm (production only) ----------------------------------

    async def run_preview_catalog(self) -> None:
        """One finite startup pass over the bundled catalog, at most two jobs.

        Hover and movers share the same per-key quote admission, so cached or
        in-flight observations are reused. Empty providers remain empty.
        """
        if self._closed or self._preview_started:
            return
        self._preview_started = True
        self._preview_task = asyncio.current_task()
        next_index = 0

        async def worker() -> None:
            nonlocal next_index
            while not self._closed and next_index < len(self._preview_catalog):
                key = self._preview_catalog[next_index]
                next_index += 1
                result: QuoteData | None = None
                try:
                    async with asyncio.timeout(_PREVIEW_QUOTE_TIMEOUT_S):
                        result = await self.quote(*key, wait_for_refresh=True)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.debug("preview warmup failed for %s:%s", *key, exc_info=True)
                if key not in self._quotes:
                    # A finished unavailable attempt is still useful to the
                    # picker: publish its explicit empty result with the
                    # normal negative TTL instead of repeating the same slow
                    # request on first hover. Never replace a concurrent good
                    # observation, and never fabricate a price or sparkline.
                    self._store_quote(key, result or self._fallback_quote(*key, None))
                self._preview_completed.add(key)

        workers = [asyncio.create_task(worker(), name=f"preview-catalog-{i}")
                   for i in range(min(2, len(self._preview_catalog)))]
        try:
            if workers:
                await asyncio.gather(*workers)
        finally:
            for task in workers:
                if not task.done():
                    task.cancel()
            if workers:
                await asyncio.gather(*workers, return_exceptions=True)
            self._preview_warming = False
            self._preview_task = None

    async def run_background(self, markets: tuple[str, ...], interval_s: float) -> None:
        """Periodically refresh movers so the first UI read is warm. Started
        by ``create_app``'s lifespan for the production cache (cancelled on
        shutdown); every cycle is wrapped so one bad refresh never stops the
        loop. Refreshes the full ``_MOVERS_MAX`` cache row set so every
        caller's slice is served warm.

        This is outbound traffic that no subscription asked for. For as long as
        the process runs, every ``interval_s`` it queries the provider endpoints
        behind the movers set of each market (venue REST for crypto, the Yahoo
        chart endpoint for equities), whether or not any client is connected."""
        while not self._closed:
            # A slow crypto sweep must not prevent equities warming at all.
            await asyncio.gather(*(self.movers(market, limit=_MOVERS_MAX) for market in markets))
            await asyncio.sleep(interval_s)

    async def aclose(self) -> None:
        """Stop admission, cancel and drain every owned quote-refresh task."""
        self._closed = True
        catalog = self._preview_task
        if catalog is not None and catalog is not asyncio.current_task():
            catalog.cancel()
            await asyncio.gather(catalog, return_exceptions=True)
        tasks = list(self._quote_refreshes.values())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._quote_refreshes.clear()
        self._preview_warming = False

    def _fresh(self, at_ns: int) -> bool:
        return self._clock() - at_ns < self._ttl_ns


# --- default (production) network seams ----------------------------------------
# Imported lazily; NEVER exercised by pytest (tests inject their own seams).


async def default_quote_fn(market: str, symbol: str, *, eurex_service=None) -> QuoteData:
    """Production single-symbol quote seam (crypto klines / equity Yahoo).

    Outbound requests go to the Binance klines endpoint for crypto and to the
    Yahoo chart endpoint for equities. They run only on a cache miss, and the
    watchlist, alerts and symbol palette reach them through the same cache.
    """
    from flowmap_server.feeds.crypto import is_crypto_market
    from flowmap_server.feeds.asset_markets import is_asset_market
    from flowmap_server.feeds.equity import EQUITY_MARKETS
    from flowmap_server.feeds.global_equity import world_mic
    from flowmap_server.feeds.hyperliquid import hyperliquid_coin, is_hyperliquid_market
    from flowmap_server.feeds.multibook import is_multibook_market, primary_leg

    from flowmap_server.feeds.eurex_official import MARKET, contract_for
    if market == MARKET:
        contract_for(symbol)
        if eurex_service is None:
            return QuoteData(market=market, symbol=symbol, reachable=False, stale=True)
        snapshot = await eurex_service.snapshot(symbol)
        candles = [bar for bar in snapshot.candles if math.isfinite(bar.c)]
        return QuoteData(market=market, symbol=symbol,
                         price=candles[-1].c if candles else None,
                         spark=[bar.c for bar in candles[-SPARK_MAX:]],
                         as_of_ns=candles[-1].ts_ns if candles else 0,
                         stale=True, reachable=bool(candles))
    if is_multibook_market(market):
        leg = primary_leg(market, symbol)
        quoted = await _crypto_quote(leg.market, leg.symbol)
        return QuoteData(
            market=market,
            symbol=symbol.upper(),
            price=quoted.price,
            change_pct=quoted.change_pct,
            spark=quoted.spark,
            as_of_ns=quoted.as_of_ns,
            stale=quoted.stale,
            reachable=quoted.reachable,
        )
    if is_hyperliquid_market(market):
        coin = hyperliquid_coin(symbol)
        quoted = await _crypto_quote("binance-usdm", f"{coin}USDT")
        return QuoteData(
            market=market,
            symbol=coin,
            price=quoted.price,
            change_pct=quoted.change_pct,
            spark=quoted.spark,
            as_of_ns=quoted.as_of_ns,
            stale=quoted.stale,
            reachable=quoted.reachable,
        )
    if market == "crypto" or is_crypto_market(market):
        return await _crypto_quote(market if market != "crypto" else "binance-spot", symbol)
    if market in EQUITY_MARKETS or market == "equity":
        return await _equity_quote(symbol)
    mic = world_mic(market)
    if mic is not None:
        return await _world_quote(market, mic, symbol)
    if is_asset_market(market):
        return await _asset_quote(market, symbol)
    return QuoteData(market=market, symbol=symbol, reachable=False, stale=True, as_of_ns=time.time_ns())


async def _bounded_quote_sweep(
    fetch: Callable[[str], Awaitable[QuoteData]],
    symbols: Sequence[str],
    deadline_s: float,
    *,
    max_in_flight: int | None = None,
) -> list[QuoteData | None]:
    """Quote every symbol in *symbols*, bounded by a wall-clock deadline.

    Unlike a bare ``asyncio.gather`` (unbounded: one hung fetch held the whole
    sweep for its full duration), past ``deadline_s`` pending fetches are
    cancelled and ``None`` is reported for them — the movers endpoint serves
    partial, honestly-ranked results instead of hanging. ``_safe_quote``
    already swallows per-fetch errors, so finished tasks carry results.
    ``max_in_flight`` limits active fetches without scheduling the remaining
    symbols; absent a limit, callers retain the full original fanout.
    """
    if not symbols:
        return []
    if max_in_flight is not None and max_in_flight < 1:
        raise ValueError("max_in_flight must be positive")
    results: list[QuoteData | None] = [None] * len(symbols)
    next_index = 0
    stopping = False
    loop = asyncio.get_running_loop()
    deadline = loop.time() + deadline_s

    async def _worker() -> None:
        nonlocal next_index
        while not stopping and next_index < len(symbols) and loop.time() < deadline:
            index = next_index
            next_index += 1
            quote = await _safe_quote(fetch, symbols[index])
            if not stopping and loop.time() < deadline:
                results[index] = quote

    width = min(len(symbols), max_in_flight or len(symbols))
    tasks = [asyncio.create_task(_worker()) for _ in range(width)]
    try:
        await asyncio.wait(tasks, timeout=deadline_s)
    finally:
        stopping = True
        for t in tasks:
            if not t.done():
                t.cancel()
        # Cancellation cannot terminate provider threads. Drain active quotes
        # so their clients close safely; the deadline stops new work/results,
        # while already-running blocking I/O may need additional cleanup time.
        await asyncio.gather(*tasks, return_exceptions=True)
    return results


async def default_movers_fn(market: str, limit: int, *, quote_fn: QuoteFn | None = None) -> list[QuoteData]:
    """Production movers seam: rank a bounded candidate set by %change.

    The change is over 24 h for crypto and since the previous regular session
    close for equity (see ``daily_change_pct``). Crypto: the curated shortlist.
    Equity: a bounded head of the curated ticker list (a full-list Yahoo sweep
    per refresh would be far too many calls).
    """
    from flowmap_server.data.universe import CRYPTO_SYMBOLS, EQUITY_TICKERS
    from flowmap_server.feeds.asset_markets import is_asset_market
    from flowmap_server.feeds.global_equity import world_mic

    if market == 'futures-eurex-official':
        return []

    mic = world_mic(market)
    if mic is not None:
        return await _world_movers(market, mic, limit)
    if is_asset_market(market):
        return await _asset_movers(market, limit)
    fetch: Callable[[str], Awaitable[QuoteData]]
    if market == "equity":
        candidates = EQUITY_TICKERS[:40]
        fetch = _equity_quote
        mkt = "equity"
        max_in_flight = EQUITY_MOVERS_CONCURRENCY
    elif market == "crypto":
        candidates = CRYPTO_SYMBOLS
        fetch = lambda s: _crypto_quote("binance-spot", s)  # noqa: E731
        mkt = "binance-spot"
        max_in_flight = CRYPTO_MOVERS_CONCURRENCY
    else:
        # Refuse rather than rank Binance rows under an unrelated label.
        raise ValueError(f"no movers pool for market {market!r}")
    if quote_fn is not None:
        fetch = lambda symbol: quote_fn(mkt, symbol)  # noqa: E731
    results = await _bounded_quote_sweep(
        fetch, candidates, MOVERS_DEADLINE_S, max_in_flight=max_in_flight
    )
    # Copies, not relabelled originals: the quotes come from the shared quote
    # cache, which other readers hold.
    quotes = [
        msgspec.structs.replace(q, market=mkt)
        for q in results if q is not None and q.change_pct is not None
    ]
    quotes.sort(key=lambda q: abs(q.change_pct or 0.0), reverse=True)
    return quotes[:limit]


async def _safe_quote(fetch: Callable[[str], Awaitable[QuoteData]], symbol: str) -> QuoteData | None:
    try:
        return await fetch(symbol)
    except Exception as exc:
        # Best effort: a failing symbol shortens the movers list, it never fails
        # the sweep. The reason is logged so a broken feed is not silent.
        logger.warning("movers quote for %s dropped: %s", symbol, type(exc).__name__)
        return None


async def _crypto_quote(market: str, symbol: str) -> QuoteData:
    # Shared with the grid backfill so every venue quotes through the same
    # path: native REST klines where the engine has them, ccxt fetchOHLCV
    # otherwise. Previously this was Binance-only in practice.
    from flowmap_server.core.backfill import crypto_klines

    now = time.time_ns()
    candles = await crypto_klines(market, symbol, interval="1h", max_bars=25, now_ns=now)
    closes = [float(c.c) for c in candles]
    last_ts = int(candles[-1].t0_ns) if candles else now
    if not closes:
        return QuoteData(market=market, symbol=symbol, reachable=True, stale=True, as_of_ns=now)
    price = closes[-1]
    first = closes[0]
    change = ((price - first) / first * 100.0) if first else None
    return QuoteData(
        market=market,
        symbol=symbol,
        price=price,
        change_pct=change,
        spark=closes[-SPARK_MAX:],
        as_of_ns=last_ts,
        stale=False,
        reachable=True,
    )


def _bar_ts_ns(bar: OHLCV) -> int:
    return int(bar.source_ts if bar.source_ts is not None else bar.local_ts)


def daily_change_pct(bars: Sequence[OHLCV]) -> tuple[float, float | None] | None:
    """Last close and its percent change against the previous regular session.

    The base is the previous session's close, as ``session_reference_close``
    defines it (New York dating). When the window holds no earlier session, the
    base is the first close of the newest session. The change is None when the
    base is not positive. Returns None when there are no usable closes at all.
    """
    usable = sorted((b for b in bars if b.close is not None), key=_bar_ts_ns)
    if not usable:
        return None
    price = float(usable[-1].close)
    base = session_reference_close(usable)
    if base is None or base <= 0:
        return price, None
    return price, (price - base) / base * 100.0


def _world_change_pct(last: float | None, prev_close: float | None) -> float | None:
    if last is None or prev_close is None or not prev_close > 0.0:
        return None
    return (last - prev_close) / prev_close * 100.0


def _world_quote_of(market: str, symbol: str, snapshot: object, now: int) -> QuoteData:
    """A display quote from one Crocodile live snapshot (``None``: nothing answered)."""
    from crocodile.equity.universal.live.model import LiveSnapshot

    if not isinstance(snapshot, LiveSnapshot) or snapshot.last is None:
        return QuoteData(market=market, symbol=symbol, reachable=snapshot is not None,
                         stale=True, as_of_ns=now)
    as_of = snapshot.source_ts_ns if snapshot.source_ts_ns is not None else snapshot.captured_ns
    return QuoteData(
        market=market,
        symbol=symbol,
        price=snapshot.last,
        change_pct=_world_change_pct(snapshot.last, snapshot.prev_close),
        as_of_ns=int(as_of),
        # A publisher that declares a delay is showing an older price by its own statement.
        stale=bool(snapshot.delay_s) or now - int(as_of) > 15 * 60 * 10**9,
        reachable=True,
    )


async def _world_quote(market: str, mic: str, symbol: str) -> QuoteData:
    """Display quote of one listing of one exchange, from Crocodile's live source chain."""
    from crocodile.equity.universal.live.model import LiveListing

    from flowmap_server.feeds.global_equity import live_feed

    now = time.time_ns()
    try:
        snapshot = await live_feed().poll(LiveListing(mic=mic, local_symbol=symbol))
    except Exception:  # a provider fault is an unreachable quote, never a 500
        logger.debug("world quote failed for %s@%s", symbol, mic, exc_info=True)
        return QuoteData(market=market, symbol=symbol, reachable=False, stale=True, as_of_ns=now)
    return _world_quote_of(market, symbol, snapshot, now)


async def _world_movers(market: str, mic: str, limit: int) -> list[QuoteData]:
    """The exchange's board ranked by absolute change since the previous close (one request)."""
    from flowmap_server.data.venues import WORLD_BOARD_LIMIT
    from flowmap_server.feeds.global_equity import live_feed

    now = time.time_ns()
    rows = await live_feed().board(mic, limit=WORLD_BOARD_LIMIT)
    quotes = [_world_quote_of(market, row.listing.local_symbol, row, now) for row in rows]
    ranked = [quote for quote in quotes if quote.change_pct is not None]
    ranked.sort(key=lambda quote: abs(quote.change_pct or 0.0), reverse=True)
    return ranked[:limit]


async def _asset_quote(market: str, symbol: str) -> QuoteData:
    """Display quote of one future, currency pair, index or bond, from Crocodile's scanner."""
    from flowmap_server.feeds.asset_markets import (
        asset_feed,
        asset_market,
        asset_ticker,
        snapshot_of,
    )

    now = time.time_ns()
    named = asset_market(market)
    try:
        if named is None:
            raise ValueError(f"{market!r} is not an asset market")
        ticker = asset_ticker(named[0], named[1], symbol)
        rows = await asset_feed().quotes([ticker])
    except Exception:  # a provider fault or a refused symbol is an unreachable quote, never a 500
        logger.debug("asset quote failed for %s:%s", market, symbol, exc_info=True)
        return QuoteData(market=market, symbol=symbol, reachable=False, stale=True, as_of_ns=now)
    row = next((item for item in rows if item.ticker == ticker), None)
    # The scanner answered and has no such row: reached, no price, stale.
    snapshot = snapshot_of(row) if row is not None else object()
    return _world_quote_of(market, symbol, snapshot, now)


async def _asset_movers(market: str, limit: int) -> list[QuoteData]:
    """One asset market's board ranked by absolute change since the previous close."""
    from flowmap_server.feeds.asset_markets import asset_board, asset_symbol, snapshot_of

    now = time.time_ns()
    rows = await asset_board(market)
    quotes = [_world_quote_of(market, asset_symbol(row), snapshot_of(row), now) for row in rows]
    ranked = [quote for quote in quotes if quote.change_pct is not None]
    ranked.sort(key=lambda quote: abs(quote.change_pct or 0.0), reverse=True)
    return ranked[:limit]


async def _equity_quote(symbol: str) -> QuoteData:
    from flowmap_server.feeds._yahoo import equity_bars

    try:
        bars = await equity_bars(symbol.upper())
    except UnknownSymbolError:
        # Yahoo answered and the ticker does not exist. That is an explicit,
        # cacheable answer, not an outage: the provider was reached, there is
        # no price, so it is stale like any other no-data quote and never a
        # fresh mark. The client's alert monitor skips stale quotes.
        return QuoteData(market="equity", symbol=symbol.upper(), reachable=True,
                         stale=True, as_of_ns=time.time_ns())
    except YahooUnavailableError:
        # Outage: no price and an unreachable marker, never a fake "fresh" quote.
        return QuoteData(market="equity", symbol=symbol.upper(), reachable=False,
                         stale=True, as_of_ns=time.time_ns())
    now = time.time_ns()
    latest = daily_change_pct(bars)
    if latest is None:
        return QuoteData(market="equity", symbol=symbol.upper(), reachable=True, stale=True, as_of_ns=now)
    price, change = latest
    usable = sorted(
        (b for b in bars if b.close is not None and math.isfinite(float(b.close)) and float(b.close) > 0.0),
        key=lambda b: int(b.source_ts if b.source_ts is not None else b.local_ts),
    )
    if not usable:
        return QuoteData(market="equity", symbol=symbol.upper(), reachable=True, stale=True, as_of_ns=now)
    closes = [float(b.close) for b in usable]
    last_bar = usable[-1]
    last_ts = int(last_bar.source_ts if last_bar.source_ts is not None else last_bar.local_ts)
    closed = not USMarketCalendar().is_market_open(
        datetime.datetime.fromtimestamp(now / 1e9, tz=datetime.timezone.utc)
    )
    return QuoteData(
        market="equity",
        symbol=symbol.upper(),
        price=price,
        change_pct=change,
        spark=closes[-SPARK_MAX:],
        as_of_ns=last_ts,
        # A stale-while-refresh cache can still contain the previous session
        # just after the market opens. Its original timestamp remains visible.
        stale=closed or now - last_ts > 3 * 60 * 10**9,
        reachable=True,
    )
