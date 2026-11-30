"""World-equity feed: any listing of any exchange Crocodile's live layer can reach.

A market string ``world-<mic>`` (``world-xist``, ``world-xtai``) names one exchange by its ISO
10383 operating MIC, and the symbol is the exchange's own local symbol (``THYAO``, ``2330``).
The feed asks Crocodile's :class:`~crocodile.equity.universal.live.feed.LiveFeed` for the
deepest view any publisher gives for that listing and states honestly which one it got:

============  ================================================================
Tier          What ``events()`` emits
============  ================================================================
book (L2)     the publisher's own resting ladder (3 to 10 price levels per side
              with real sizes), re-read every few seconds: ``depth`` is
              ``L2-snapshot``, exactly the reading of a polled crypto book. BBO
              from the top of that ladder. Tape from the publisher's prints (or
              its last print), side **inferred** by the quote rule.
top (L1)      the publisher's best bid and ask with sizes: ``depth`` is ``L1``.
              Tape as above.
last (SYNTH)  no publisher exposes resting orders for the listing: the same
              two-sided volume-at-price profile the keyless US tier draws, from
              the session's one-minute bars, split at the last price. Tape is
              the polled last price, sized by the session-volume change when the
              publisher states one. ``depth`` is ``SYNTH``.
============  ================================================================

The tier is fixed at construction, with no I/O: it is the deepest tier the market's source chain
declares, and only while the exchange calendar says the market is open. A closed market gets the
``SYNTH`` reading, because what can be drawn then is the last session's volume profile, never a
book. A book-tier feed draws no synthetic history: its warmup emits the session's real bars for
the price overlay and nothing into the depth grid, so a real ladder is never shown beside an
estimated one under one badge. A book-tier chain can still answer a listing without a ladder
(Cboe Europe's files omit some shares, so Volvo B is read from a last-price source): after
``_LADDERLESS_POLLS_BEFORE_SYNTH`` such answers, with no ladder ever seen, the feed says so in a
marker, restates its capability as ``SYNTH`` and draws the profile instead of nothing. An open
``SYNTH`` market with neither bars nor a stated volume (a board that states only a price) draws
that price as one level, the reading a closed market gets.

Session authority is :func:`crocodile.core.markets.calendar.calendar_for`: the exchange's own
calendar where the library knows it, otherwise weekdays outside the market's weekend.

``now_ns_fn`` / ``bars_fn`` / ``snapshot_fn`` / ``sleep_fn`` are injectable seams so pytest never
touches the network.
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime
import logging
import math
import unicodedata
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence

import numpy as np

from crocodile.core.markets.calendar import ExchangeCalendar, calendar_for
from crocodile.core.markets.errors import MarketError
from crocodile.core.markets.exchanges import ExchangeRegistry
from crocodile.core.markets.symbols import validate_local_symbol
from crocodile.core.schema.enums import AssetClass
from crocodile.core.schema.records import OHLCV as EqBar
from crocodile.equity.universal.live.feed import LiveFeed
from crocodile.equity.universal.live.model import TIER_RANK, LiveListing, LiveSnapshot, LiveTier
from crocodile.equity.universal.live.registry import coverage, sources_for
from crocodile.core.tape import TickRule

from flowmap_server.config import Config
from flowmap_server.core.backfill import Candle, default_backfill_fn
from flowmap_server.feeds.base import BarSample, BookState, DropCounters, FeedEvent, ts_ns_sane
from flowmap_server.feeds.equity import EquityFeed, _closed_marker_text
from flowmap_server.feeds.equity_profile import _bar_ts, _ProfileBuilder
from flowmap_server.feeds.session_tape import (
    BAR_VENUE,
    SYNTH_VENUE,
    PollTape,
    closing_bbo,
    closing_print,
    last_price_print,
    session_prints,
    split_bar_sample,
)
from flowmap_server.proto.events import (
    BBO,
    Marker,
    Trade,
)

__all__ = [
    "WORLD_VENUE",
    "GlobalEquityFeed",
    "close_live_feed",
    "is_world_market",
    "live_feed",
    "world_backfill_fn",
    "world_capability",
    "world_market",
    "world_mic",
    "world_mics",
]

logger = logging.getLogger(__name__)

WORLD_VENUE = "world"
_PREFIX = WORLD_VENUE + "-"
# Book tiers re-read the publisher's ladder at this cadence (the sources' own floor is 5 s).
_BOOK_POLL_NS = 5 * 10**9
# A ladder older than this is not re-asserted as the live book: the publisher stopped answering.
_BOOK_STALE_NS = 45 * 10**9
_POLL_FAILURES_BEFORE_NOTICE = 3
# Answers without a ladder, from a book-tier chain that never showed one, before the profile.
_LADDERLESS_POLLS_BEFORE_SYNTH = 3
_MINUTE_NS = 60 * 10**9
# The chart source runs minutes behind the market. Up to this much of that delay is drawn with
# the profile as last known; a longer silence is not a delay, and the picture starts cold.
_DELAY_BRIDGE_MAX_NS = 30 * _MINUTE_NS
_SYNTH_VENUE = SYNTH_VENUE
_BAR_VENUE = BAR_VENUE
_DEPTH_OF_TIER: dict[LiveTier, str] = {
    LiveTier.L2: "L2-snapshot",
    LiveTier.L1: "L1",
    LiveTier.LAST: "SYNTH",
}

# A closed market's closing quote is asked for once, bounded so a slow publisher cannot hold
# the chart's start.
_CLOSED_POLL_TIMEOUT_S = 8.0

SnapshotFn = Callable[[], Awaitable[LiveSnapshot | None]]


def world_market(mic: str) -> str:
    """The market string of one exchange: ``XIST`` -> ``world-xist``."""
    return _PREFIX + mic.lower()


def world_mic(market: str) -> str | None:
    """The operating MIC a ``world-<mic>`` market names, or ``None`` when it names none."""
    lowered = market.lower()
    if not lowered.startswith(_PREFIX):
        return None
    mic = lowered[len(_PREFIX) :].upper()
    return mic if mic in world_mics() else None


def is_world_market(market: str) -> bool:
    return world_mic(market) is not None


_MICS: frozenset[str] | None = None


def world_mics() -> frozenset[str]:
    """Every operating MIC with a live source chain (sanctioned markets stay closed)."""
    global _MICS
    if _MICS is None:
        _MICS = frozenset(row.mic for row in coverage() if not row.closed and row.sources)
    return _MICS


_LIVE: LiveFeed | None = None


def live_feed() -> LiveFeed:
    """The process-wide Crocodile live feed (one HTTP session per publisher)."""
    global _LIVE
    if _LIVE is None:
        _LIVE = LiveFeed()
    return _LIVE


async def close_live_feed() -> None:
    """Close the shared live feed's sessions. Safe to call when it was never opened."""
    global _LIVE
    feed, _LIVE = _LIVE, None
    if feed is not None:
        await feed.close()


async def world_backfill_fn(
    market: str, symbol: str, *, max_cols: int, now_ns: int
) -> Sequence[Candle]:
    """The app's backfill seam: world markets here, every other market as before.

    A ``world-<mic>`` market gets the session's one-minute bars of the listing as backfill
    candles: the same reconstruction the US equity and crypto markets get (real bar prices
    and volume, drawn as a volume-at-price history and badged ``reconstructed``). Empty when
    the chart source does not cover the exchange or cannot be read, which is a clean cold
    start. Any other market is handed to :func:`default_backfill_fn` unchanged.
    """
    mic = world_mic(market)
    if mic is None:
        return await default_backfill_fn(market, symbol, max_cols=max_cols, now_ns=now_ns)
    if max_cols <= 0:
        return []
    try:
        bars = await live_feed().minute_bars(LiveListing(mic=mic, local_symbol=symbol))
    except Exception:  # backfill is best-effort; cold start on any error
        logger.warning("world backfill failed for %s:%s; cold start", market, symbol, exc_info=True)
        return []
    return [
        Candle(t0_ns=bar.ts_ns, o=bar.open, h=bar.high, l=bar.low, c=bar.close, volume=bar.volume)
        for bar in bars[-max_cols:]
    ]


def _declared_tier(mic: str) -> LiveTier:
    chain = sources_for(mic)
    if not chain:
        return LiveTier.LAST
    return min((cls.tier_for(mic) for cls in chain), key=TIER_RANK.__getitem__)


def world_capability(tier: LiveTier) -> dict[str, object]:
    """The capability a world feed states for one tier."""
    if tier is LiveTier.LAST:
        # No publisher states a side here: prints carry the tick rule's side (uptick buy,
        # downtick sell), so delta and order flow read as inferred, never as the exchange's.
        return {
            "depth": "SYNTH",
            "tape": "poll",
            "trade_side": "inferred",
            "cvd": "inferred",
            "vwap": "approx",
            "markers": ["gap", "session_break"],
        }
    return {
        "depth": _DEPTH_OF_TIER[tier],
        "tape": "poll",
        "trade_side": "inferred",
        "cvd": "inferred",
        "vwap": "approx",
        "markers": ["gap", "session_break"],
    }


def _profile_tick_for(price: float) -> float:
    """Volume-at-price bucket: the fifth significant digit of the price."""
    if not math.isfinite(price) or price <= 0.0:
        return 0.01
    return 10.0 ** (math.floor(math.log10(price)) - 4)


class GlobalEquityFeed(EquityFeed):
    """One listing of one exchange (implements the Feed protocol).

    A subclass of :class:`EquityFeed` so the session layer's equity handling (closed-market
    warmup, the keyless replay gate, the closed banner) applies unchanged; it reports the
    ``keyless`` tier for that purpose and states its real depth in ``capability``.
    """

    # The grid cannot know a listing's price scale before the first book: a 0.05 penny stock
    # and a 200,000 KRW share need ticks seven decades apart.
    price_adaptive_tick = True

    def __init__(
        self,
        symbol: str,
        mic: str,
        cfg: Config,
        *,
        live: LiveFeed | None = None,
        now_ns_fn: Callable[[], int] | None = None,
        bars_fn: Callable[[], Awaitable[Sequence[EqBar]]] | None = None,
        snapshot_fn: SnapshotFn | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] | None = None,
        calendar: ExchangeCalendar | None = None,
        stats: DropCounters | None = None,
    ) -> None:
        super().__init__(
            symbol, cfg, now_ns_fn=now_ns_fn, bars_fn=bars_fn, sleep_fn=sleep_fn, stats=stats
        )
        self.mic = mic.upper()
        ExchangeRegistry().get(self.mic)
        # A local symbol keeps the exchange's own spelling and case (``RRl`` is not ``RRL``).
        # It is checked here, before any request is built from it: a symbol the engine's
        # listing grammar refuses (whitespace, control characters, ``@`` or ``:``) is a
        # refused subscribe, not a feed that fails on its first poll. The empty symbol is the
        # capability probe the directory uses, as it does for the crypto feed.
        spelled = unicodedata.normalize("NFC", symbol.strip())
        if spelled:
            try:
                spelled = validate_local_symbol(spelled)
            except MarketError as exc:
                raise ValueError(f"invalid symbol for {self.mic}: {exc}") from exc
        self.symbol = spelled
        self.market = world_market(self.mic)
        self._listing = LiveListing(mic=self.mic, local_symbol=self.symbol)
        self._world_calendar = calendar if calendar is not None else calendar_for(self.mic)
        self._tz = self._world_calendar.tz
        self._live = live
        self._snapshot_fn = snapshot_fn
        declared = _declared_tier(self.mic)
        self.live_tier = declared if not self.is_closed_now() else LiveTier.LAST
        self.capability = world_capability(self.live_tier)
        # Which exchange this is, for the client: its clocks read in the exchange's own zone
        # and its prices in the exchange's currency. Flat scalars, like every capability key.
        info = ExchangeRegistry().get(self.mic)
        self.capability.update(
            {
                "exchange_mic": self.mic,
                "exchange_name": info.name.title(),
                "exchange_tz": str(self._tz),
                "currency": info.currency,
            }
        )
        self._reset_tape_state()

    def _reset_tape_state(self) -> None:
        """Forget what the tape has seen: a fresh stream repeats nothing and owes nothing."""
        self._tape = PollTape(quote_rule=self.live_tier is not LiveTier.LAST)
        self._bar_rule = TickRule()
        self._session_bar_snapshot: LiveSnapshot | None = None
        self._closing_polled = False
        self._closing_answer: LiveSnapshot | None = None

    def _bar_sample(self, bar: EqBar) -> BarSample:
        """A bar for the price overlay, its volume split by the tick rule (``cvd: inferred``)."""
        return split_bar_sample(bar, self._bar_rule)

    # -- seams the asset markets replace (feeds.asset_markets) --------------------------

    def _record_symbol(self) -> str:
        """The symbol the bar records of this feed carry."""
        return self._listing.symbol

    def _make_builder(self) -> _ProfileBuilder:
        return _ProfileBuilder(self._profile_tick)

    def _on_snapshot(self, builder: _ProfileBuilder, snapshot: LiveSnapshot, now: int) -> None:
        """A live poll answered. A listing's profile grows from its minute bars alone."""

    def _delay_bridge_ts(self, last_bar_ts: int, now: int) -> int | None:
        """Where the chart's delay begins: the end of the last charted minute, or ``None``.

        The live profile is the session's bars as far as the chart has them, asserted at the
        present. The chart is minutes late, so between its last minute and the first live
        column there is a stretch with no bar. Stating the profile once at the start of that
        stretch lets the grid carry it to the present: the same reading the live columns
        give, over the minutes the chart has not caught up with. ``None`` when there is no
        such stretch, when it is too long to be a delay, or when the bars are another
        session's.
        """
        start = last_bar_ts + _MINUTE_NS
        if last_bar_ts <= 0 or start >= now or now - start > _DELAY_BRIDGE_MAX_NS:
            return None
        if self._stale_profile_date(last_bar_ts, now) is not None:
            return None
        return start

    # -- tier / session ---------------------------------------------------------

    def _select_tier(self) -> str:
        return "keyless"

    def _et_date(self, ts_ns: int) -> datetime.date:  # type: ignore[override]
        """Exchange-local date of a stamp (the base groups bars by New York date)."""
        return (
            datetime.datetime.fromtimestamp(ts_ns / 1e9, tz=datetime.timezone.utc)
            .astimezone(self._tz)
            .date()
        )

    def _session_state(self, now_ns: int) -> tuple[str, int | None]:
        now = datetime.datetime.fromtimestamp(now_ns / 1e9, tz=datetime.timezone.utc)
        day = now.astimezone(self._tz).date()
        calendar = self._world_calendar
        try:
            if calendar.is_session(day) and (
                calendar.session_open_utc(day) <= now < calendar.session_close_utc(day)
            ):
                return "open", None
        except (MarketError, ValueError):
            logger.debug("calendar of %s has no answer for %s", self.mic, day, exc_info=True)
        return "closed", self._next_world_open_ns(now)

    def _next_world_open_ns(self, now: datetime.datetime) -> int | None:
        day = now.astimezone(self._tz).date()
        calendar = self._world_calendar
        for add in range(0, 12):
            candidate = day + datetime.timedelta(days=add)
            try:
                if not calendar.is_session(candidate):
                    continue
                opens = calendar.session_open_utc(candidate)
            except (MarketError, ValueError):
                continue
            if opens > now:
                return int(opens.timestamp() * 1e9)
        return None

    # -- data seams ---------------------------------------------------------------

    def _feed(self) -> LiveFeed:
        return self._live if self._live is not None else live_feed()

    async def _default_fetch_bars(self) -> Sequence[EqBar]:
        """Today's one-minute bars as engine bar records; empty when the chart has none."""
        now = self._now_ns()
        bars = await self._feed().minute_bars(self._listing)
        return [
            EqBar(
                "yahoo_chart",
                self._record_symbol(),
                self.symbol,
                now,
                AssetClass.EQUITY,
                bar.ts_ns,
                interval="1m",
                open=bar.open,
                high=bar.high,
                low=bar.low,
                close=bar.close,
                volume=bar.volume,
            )
            for bar in bars
        ]

    async def _fetch_bars(self) -> Sequence[EqBar]:
        bars = list(await super()._fetch_bars())
        if not bars:
            fallback = await self._session_bar()
            if fallback is not None:
                bars = [fallback]
        for bar in bars:
            if math.isfinite(bar.close) and bar.close > 0.0:
                self._profile_tick = _profile_tick_for(float(bar.close))
                break
        return bars

    async def _refresh_bars(self) -> Sequence[EqBar]:
        """Minute bars for a live refresh. The session fallback is warmup-only: its figures are
        the session's cumulative totals, so adding it again each refresh would count the volume
        once more on every minute."""
        return await EquityFeed._fetch_bars(self)

    async def _session_bar(self) -> EqBar | None:
        """The session's own bar, from the publisher's session figures, when there are no
        minute bars. Built only from stated numbers: a session with no stated volume, high or
        low gives no bar, and so no profile."""
        snapshot = await self._poll_snapshot_safe()
        if snapshot is None:
            return None
        self._session_bar_snapshot = snapshot
        last, high, low, volume = snapshot.last, snapshot.high, snapshot.low, snapshot.volume
        if last is None or volume is None or not volume > 0.0:
            return None
        if high is None or low is None:
            # A board that states the open and the last price but no range: the session at
            # least reached both. With neither, the session's bar is its last price alone.
            stated = [value for value in (snapshot.open, last) if value is not None and value > 0.0]
            high = max(stated) if high is None else high
            low = min(stated) if low is None else low
        ts = snapshot.source_ts_ns if snapshot.source_ts_ns is not None else snapshot.captured_ns
        return EqBar(
            snapshot.source,
            self._record_symbol(),
            snapshot.symbol_raw,
            snapshot.captured_ns,
            AssetClass.EQUITY,
            ts,
            interval="1d",
            open=snapshot.open if snapshot.open is not None else last,
            high=high,
            low=low,
            close=last,
            volume=volume,
        )

    async def _poll_snapshot(self) -> LiveSnapshot | None:
        if self._snapshot_fn is not None:
            return await self._snapshot_fn()
        feed = self._feed()
        self._listing = await feed.identify(self._listing)
        return await feed.poll(self._listing)

    async def _poll_snapshot_safe(self) -> LiveSnapshot | None:
        try:
            return await self._poll_snapshot()
        except asyncio.CancelledError:
            raise
        except Exception:  # a stale tape is honest; never kill the loop
            logger.debug("live poll failed for %s@%s", self.symbol, self.mic, exc_info=True)
            return None

    # -- snapshot -> events ---------------------------------------------------------

    @staticmethod
    def _book_of(snapshot: LiveSnapshot, ts_ns: int) -> BookState | None:
        """The publisher's sized ladder as a book, or ``None`` when it has no sized level."""
        bids = [(level.price, level.size) for level in snapshot.bids if level.size is not None]
        asks = [(level.price, level.size) for level in snapshot.asks if level.size is not None]
        if not bids and not asks:
            return None
        return BookState(
            ts_ns=ts_ns,
            bid_px=np.array([price for price, _ in bids], dtype=np.float64),
            bid_sz=np.array([size for _, size in bids], dtype=np.float64),
            ask_px=np.array([price for price, _ in asks], dtype=np.float64),
            ask_sz=np.array([size for _, size in asks], dtype=np.float64),
            source=snapshot.source,
            provenance="native",
            observed_ns=snapshot.captured_ns,
        )

    def _trades_of(self, snapshot: LiveSnapshot, now: int) -> list[Trade]:
        """The prints this poll adds to the tape (:class:`~.session_tape.PollTape`)."""
        return self._tape.prints_of(snapshot, now, _SYNTH_VENUE)

    # -- a closed market: the shown session's tape and closing quote ---------------------

    def _unit_ticks(self) -> bool:
        """True when the instrument's bars carry no volume, so a minute is a tick, not a print.

        Listings trade volume; the asset markets that have none (currency pairs, indices,
        yields) say so by overriding this."""
        return False

    async def _closing_snapshot(self) -> LiveSnapshot | None:
        """The publisher's statement of the session just ended: one poll, bounded in time."""
        if self._session_bar_snapshot is not None:
            return self._session_bar_snapshot
        if not self._closing_polled:
            self._closing_polled = True
            try:
                self._closing_answer = await asyncio.wait_for(
                    self._poll_snapshot_safe(), _CLOSED_POLL_TIMEOUT_S
                )
            except TimeoutError:
                self._closing_answer = None
        return self._closing_answer

    async def _last_known_profile(
        self, builder: _ProfileBuilder, last_bar_ts: int, now: int
    ) -> AsyncIterator[FeedEvent]:
        """A market with no bars and no stated session volume (closed, or a board that states
        only a price): one level at the last known price (the last price, or the previous close
        when nothing traded), badged SYNTH."""
        snapshot = await self._closing_snapshot()
        price = snapshot.last_known if snapshot is not None else None
        if snapshot is None or price is None or not (math.isfinite(price) and price > 0.0):
            return
        if builder.add_volume(float(price), 1.0):
            stamp = snapshot.source_ts_ns
            if stamp is None or not ts_ns_sane(stamp, now_ns=now):
                stamp = last_bar_ts or now
            yield builder.book_state(stamp, float(price))

    async def _closed_session_events(
        self, warmup: Sequence[EqBar], last_bar_ts: int, now: int
    ) -> AsyncIterator[FeedEvent]:
        """What a closed market can still show: the session's derived prints (without minute
        bars: the closing print, the publisher's own tape or its last price), then the closing
        quote. Every event carries the session's own time."""
        snapshot = await self._closing_snapshot()
        prev_close = snapshot.prev_close if snapshot is not None else None
        prints = session_prints(warmup, prev_close, unit=self._unit_ticks())
        if not prints:
            closing = self._closing_print(warmup)
            if closing is not None:
                prints = [closing]
            elif snapshot is not None and snapshot.prints:
                self._tape = PollTape(quote_rule=self._tape.quote_rule, seed=prev_close)
                prints = self._tape.publisher_prints(snapshot, now)
            elif snapshot is not None:
                single = last_price_print(snapshot, last_bar_ts, now)
                prints = [single] if single is not None else []
        for trade in sorted(prints, key=lambda item: item.ts_ns):
            yield trade
        if snapshot is not None:
            stamp = snapshot.source_ts_ns
            if stamp is None or not ts_ns_sane(stamp, now_ns=now):
                stamp = max(last_bar_ts, prints[-1].ts_ns if prints else 0) or snapshot.captured_ns
            quote = closing_bbo(snapshot, stamp)
            if quote is not None:
                yield quote

    @staticmethod
    def _closing_print(bars: Sequence[EqBar]) -> Trade | None:
        """The last minute of the shown session that traded, as one display print."""
        return closing_print(bars)

    # -- feed protocol ----------------------------------------------------------------

    async def _keyless_events(self, *, history_only: bool = False) -> AsyncIterator[FeedEvent]:
        self._reset_tape_state()
        try:
            bars = await self._fetch_bars()
        except Exception:  # a failed warmup must degrade, not kill the feed
            logger.warning("world warmup bars failed for %s@%s", self.symbol, self.mic, exc_info=True)
            bars = []
        warmup = self._select_warmup_bars(bars)
        builder = self._make_builder()
        synth = self.live_tier is LiveTier.LAST
        last_bar_ts = 0
        ref: float | None = None
        for index, bar in enumerate(warmup):
            ts = _bar_ts(bar)
            last_bar_ts = max(last_bar_ts, ts)
            ref = float(bar.close)
            # A book tier keeps the profile too, unshown, for a listing its chain has no ladder for.
            builder.add_bar(bar)
            if synth:
                yield builder.book_state(ts, ref)
            yield self._bar_sample(bar)
            if index % 8 == 7:
                await asyncio.sleep(0)

        now = self._now_ns()
        state, next_open = self._session_state(now)
        if state == "closed" or history_only:
            self.feed_state = "closed"
            self.next_open_ts = next_open
            if history_only:
                if synth and not builder.has_profile():
                    async for event in self._last_known_profile(builder, last_bar_ts, now):
                        yield event
                async for event in self._closed_session_events(warmup, last_bar_ts, now):
                    yield event
            yield Marker(
                ts_ns=last_bar_ts or now,
                kind="session_break",
                text=_closed_marker_text(builder.has_profile()),
            )
            return
        # The tape opens with this session's minutes, as a closed market's does: a book tier's
        # publisher may state no last price yet (Cboe before its first print of the day). An
        # earlier session's bars open nothing.
        if self._stale_profile_date(last_bar_ts, now) is None:
            for trade in session_prints(warmup, None, unit=self._unit_ticks()):
                yield trade
        bridge = self._delay_bridge_ts(last_bar_ts, now)
        if synth and bridge is not None and builder.has_profile():
            yield builder.book_state(bridge, ref)
        if synth and not builder.has_profile():
            async for event in self._last_known_profile(builder, last_bar_ts, now):
                yield event
        async for event in self._world_live(builder, last_bar_ts, ref):
            yield event

    async def _world_live(
        self, builder: _ProfileBuilder, last_bar_ts: int, ref: float | None
    ) -> AsyncIterator[FeedEvent]:
        """One column per grid tick: the publisher's ladder (book tiers) or the session's
        volume profile split at the last price (``SYNTH``); a poll every few seconds."""
        synth = self.live_tier is LiveTier.LAST
        grid_s = self._cfg.dt_equity_keyless_grid_ns / 1e9
        poll_ns = self._cfg.dt_equity_keyless_ns if synth else _BOOK_POLL_NS
        next_refresh = self._now_ns() + self._bar_refresh_ns
        next_poll = self._now_ns()
        poll: asyncio.Task[LiveSnapshot | None] | None = None
        book: BookState | None = None
        book_seen_ns = 0
        stale_announced = False
        ladderless = 0
        try:
            while True:
                now = self._now_ns()
                state, next_open = self._session_state(now)
                if state == "closed":
                    self.feed_state = "closed"
                    self.next_open_ts = next_open
                    yield Marker(
                        ts_ns=now,
                        kind="session_break",
                        text=_closed_marker_text(builder.has_profile()),
                    )
                    return

                if synth and now >= next_refresh:
                    try:
                        for bar in self._select_warmup_bars(await self._refresh_bars()):
                            ts = _bar_ts(bar)
                            if ts > last_bar_ts and builder.add_bar(bar):
                                last_bar_ts = ts
                                yield self._bar_sample(bar)
                    except Exception:  # a stale profile survives a bad refresh
                        logger.warning("world bar refresh failed for %s@%s", self.symbol, self.mic,
                                       exc_info=True)
                    next_refresh = now + self._bar_refresh_ns

                if poll is None and now >= next_poll:
                    poll = asyncio.create_task(
                        self._poll_snapshot_safe(), name=f"world-poll:{self.symbol}@{self.mic}"
                    )
                    next_poll = now + poll_ns
                if poll is not None and poll.done():
                    snapshot = poll.result()
                    poll = None
                    if snapshot is None or snapshot.is_empty:
                        self.poll_failures += 1
                        inc_poll = getattr(self._stats, "inc_poll_failures", None)
                        if callable(inc_poll):
                            inc_poll()
                        if self.poll_failures == _POLL_FAILURES_BEFORE_NOTICE:
                            yield Marker(
                                ts_ns=now,
                                kind="gap",
                                text=(
                                    f"no live answer after {self.poll_failures} polls; "
                                    "the last values may be stale"
                                ),
                            )
                    else:
                        self.poll_failures = 0
                        reference = snapshot.reference_price
                        if reference is not None and math.isfinite(reference) and reference > 0.0:
                            ref = float(reference)
                        if not synth:
                            fresh = self._book_of(snapshot, now)
                            if fresh is None and book is None:
                                ladderless += 1
                                if ladderless >= _LADDERLESS_POLLS_BEFORE_SYNTH:
                                    synth, poll_ns = True, self._cfg.dt_equity_keyless_ns
                                    self.capability.update(world_capability(LiveTier.LAST))
                                    yield Marker(ts_ns=now, kind="gap", text=(
                                        f"{snapshot.source} states no order book for this "
                                        "listing: drawing the session's volume profile (SYNTH)"))
                            if fresh is not None:
                                book, book_seen_ns = fresh, now
                                bid, ask = snapshot.best_bid, snapshot.best_ask
                                if (
                                    bid is not None and ask is not None
                                    and bid.size is not None and ask.size is not None
                                ):
                                    bpx, apx = float(bid.price), float(ask.price)
                                    bsz, asz = float(bid.size), float(ask.size)
                                    if (
                                        math.isfinite(bpx) and bpx > 0.0
                                        and math.isfinite(apx) and apx > 0.0
                                        and math.isfinite(bsz) and bsz >= 0.0
                                        and math.isfinite(asz) and asz >= 0.0
                                    ):
                                        yield BBO(ts_ns=now, bid_px=bpx, bid_sz=bsz,
                                                  ask_px=apx, ask_sz=asz)
                        self._on_snapshot(builder, snapshot, now)
                        for trade in self._trades_of(snapshot, now):
                            yield trade

                if synth:
                    stale_date = self._stale_profile_date(last_bar_ts, now)
                    if stale_date is not None:
                        self.feed_state = "degraded"
                        if not stale_announced:
                            stale_announced = True
                            yield Marker(
                                ts_ns=now,
                                kind="gap",
                                text=(
                                    f"stale profile from {stale_date.isoformat()}: "
                                    "live depth withheld until today's bars load"
                                ),
                            )
                    else:
                        stale_announced = False
                        self.feed_state = "live"
                        yield builder.book_state(now, ref)
                elif book is not None and now - book_seen_ns <= _BOOK_STALE_NS:
                    self.feed_state = "live"
                    stale_announced = False
                    yield BookState(
                        ts_ns=now,
                        bid_px=book.bid_px,
                        bid_sz=book.bid_sz,
                        ask_px=book.ask_px,
                        ask_sz=book.ask_sz,
                        source=book.source,
                        provenance=book.provenance,
                        observed_ns=book.observed_ns,
                    )
                elif book is not None:
                    # The publisher stopped answering: the last ladder is withheld, not held up
                    # as the current book.
                    self.feed_state = "degraded"
                    if not stale_announced:
                        stale_announced = True
                        yield Marker(ts_ns=now, kind="gap",
                                     text="order book withheld: the publisher stopped answering")
                await self._sleep(grid_s)
        finally:
            if poll is not None and not poll.done():
                poll.cancel()
                with contextlib.suppress(BaseException):
                    await poll
