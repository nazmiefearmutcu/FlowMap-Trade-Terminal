"""A closed world market still fills the tape, the quote line, the delta and the heatmap.

The session boot of a closed market reads ``closed_history_events()``: the shown session's
profile and bars, then what the tape and the quote line can still show. Every test here is
network-free: bars and snapshots are scripted.
"""

from __future__ import annotations

import datetime
from collections.abc import AsyncGenerator, Sequence
from typing import cast
from zoneinfo import ZoneInfo

import numpy as np
import pytest

from crocodile.core.markets.calendar import ExchangeCalendar
from crocodile.core.schema.enums import AssetClass
from crocodile.core.schema.records import OHLCV as StkBar
from crocodile.equity.universal.live.model import LiveLevel, LiveListing, LiveSnapshot, LiveTier
from flowmap_server.config import Config
from flowmap_server.core.grid import Grid, GridCfg
from flowmap_server.feeds.base import BarSample, BookState, FeedEvent
from flowmap_server.feeds.global_equity import GlobalEquityFeed, world_capability

from flowmap_server.proto.events import (
    BBO,
    MODE_SYNTH_PROFILE,
    SIDE_BUY,
    SIDE_SELL,
    SIDE_SRC_INFERRED,
    SIDE_SRC_NA,
    SIDE_UNKNOWN,
    Marker,
    Trade,
)

IST = ZoneInfo("Europe/Istanbul")
FRI = datetime.date(2026, 11, 13)
SAT = datetime.date(2026, 11, 14)
MIN = 60 * 10**9


def _at(day: datetime.date, hh: int, mm: int = 0) -> int:
    return int(datetime.datetime.combine(day, datetime.time(hh, mm), tzinfo=IST).timestamp() * 1e9)


class _Clock:
    def __init__(self, now: int) -> None:
        self.now = now

    def __call__(self) -> int:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += round(seconds * 1e9)


class _Weekdays:
    tz = IST

    def is_session(self, d: datetime.date) -> bool:
        return d.weekday() < 5

    def session_open_utc(self, d: datetime.date) -> datetime.datetime:
        return datetime.datetime.combine(d, datetime.time(10, 0), tzinfo=IST).astimezone(
            datetime.UTC
        )

    def session_close_utc(self, d: datetime.date) -> datetime.datetime:
        return datetime.datetime.combine(d, datetime.time(18, 0), tzinfo=IST).astimezone(
            datetime.UTC
        )


def _bar(
    ts: int,
    close: float,
    volume: float,
    *,
    interval: str = "1m",
    high: float | None = None,
    low: float | None = None,
) -> StkBar:
    return StkBar(
        source="yahoo_chart",
        symbol="THYAO@XIST",
        symbol_raw="THYAO",
        asset_class=AssetClass.EQUITY,
        local_ts=ts,
        source_ts=ts,
        interval=interval,
        open=close,
        high=close if high is None else high,
        low=close if low is None else low,
        close=close,
        volume=volume,
    )


def _snapshot(**fields: object) -> LiveSnapshot:
    base: dict[str, object] = {
        "source": "site_test",
        "listing": LiveListing(mic="XIST", local_symbol="THYAO"),
        "symbol_raw": "THYAO",
        "captured_ns": _at(SAT, 12),
    }
    base.update(fields)
    return LiveSnapshot(**base)  # type: ignore[arg-type]


def _feed(bars: Sequence[StkBar], snapshot: LiveSnapshot | None) -> GlobalEquityFeed:
    clock = _Clock(_at(SAT, 12))

    async def bars_fn() -> list[StkBar]:
        return list(bars)

    async def snapshot_fn() -> LiveSnapshot | None:
        return snapshot

    return GlobalEquityFeed(
        "THYAO",
        "XIST",
        Config(),
        now_ns_fn=clock,
        bars_fn=bars_fn,
        snapshot_fn=snapshot_fn,
        sleep_fn=clock.sleep,
        calendar=cast(ExchangeCalendar, _Weekdays()),
    )


async def _history(feed: GlobalEquityFeed) -> list[FeedEvent]:
    out: list[FeedEvent] = []
    gen = cast(AsyncGenerator[FeedEvent, None], feed.closed_history_events())
    try:
        async for event in gen:
            out.append(event)
    finally:
        await gen.aclose()
    return out


def test_a_synth_world_market_states_an_inferred_side() -> None:
    capability = world_capability(LiveTier.LAST)
    assert capability["trade_side"] == "inferred"
    assert capability["cvd"] == "inferred"


@pytest.mark.asyncio
async def test_the_closed_tape_is_the_shown_sessions_minutes_with_tick_rule_sides() -> None:
    closes = [(310.0, 100.0), (311.0, 50.0), (311.0, 0.0), (310.5, 20.0), (310.5, 5.0)]
    bars = [_bar(_at(FRI, 17, m), c, v) for m, (c, v) in enumerate(closes)]
    feed = _feed(bars, _snapshot(last=310.5, prev_close=309.0))
    events = await _history(feed)
    tape = [e for e in events if isinstance(e, Trade)]
    assert [(t.ts_ns, t.price, t.size) for t in tape] == [
        (_at(FRI, 17, 0), 310.0, 100.0),
        (_at(FRI, 17, 1), 311.0, 50.0),
        (_at(FRI, 17, 3), 310.5, 20.0),
        (_at(FRI, 17, 4), 310.5, 5.0),
    ]
    # Seeded by the previous close 309.0: an uptick, an uptick, a downtick, a zero tick.
    assert [t.side for t in tape] == [SIDE_BUY, SIDE_BUY, SIDE_SELL, SIDE_SELL]
    assert all(t.side_src == SIDE_SRC_INFERRED and t.venue == "bar" for t in tape)
    assert isinstance(events[-1], Marker) and events[-1].kind == "session_break"


@pytest.mark.asyncio
async def test_the_closed_bars_carry_the_tick_rule_split_of_their_volume() -> None:
    bars = [_bar(_at(FRI, 17, m), c, 10.0) for m, c in enumerate((100.0, 101.0, 100.5, 100.5))]
    events = await _history(_feed(bars, None))
    samples = [e for e in events if isinstance(e, BarSample)]
    # No tick for the first minute; then buy, sell, and the zero tick repeats the sell.
    assert [(s.buy, s.sell) for s in samples] == [(0.0, 0.0), (10.0, 0.0), (0.0, 10.0), (0.0, 10.0)]


@pytest.mark.asyncio
async def test_the_closing_quote_is_stated_when_the_publisher_sizes_both_sides() -> None:
    bars = [_bar(_at(FRI, 17, 59), 310.0, 10.0)]
    snapshot = _snapshot(
        last=310.0,
        source_ts_ns=_at(FRI, 18, 0),
        bids=(LiveLevel(price=309.75, size=1200.0),),
        asks=(LiveLevel(price=310.0, size=800.0),),
    )
    events = await _history(_feed(bars, snapshot))
    quotes = [e for e in events if isinstance(e, BBO)]
    assert len(quotes) == 1
    quote = quotes[0]
    assert (quote.bid_px, quote.bid_sz, quote.ask_px, quote.ask_sz) == (
        309.75,
        1200.0,
        310.0,
        800.0,
    )
    assert quote.ts_ns == _at(FRI, 18, 0)


@pytest.mark.asyncio
async def test_a_price_only_top_of_book_states_no_quote() -> None:
    bars = [_bar(_at(FRI, 17, 59), 310.0, 10.0)]
    snapshot = _snapshot(
        last=310.0,
        bids=(LiveLevel(price=309.75, size=None),),
        asks=(LiveLevel(price=310.0, size=None),),
    )
    events = await _history(_feed(bars, snapshot))
    assert not [e for e in events if isinstance(e, BBO)]


@pytest.mark.asyncio
async def test_a_session_known_only_by_its_figures_is_spread_over_its_range() -> None:
    snapshot = _snapshot(
        last=1323.0,
        open=1300.0,
        high=1330.0,
        low=1290.0,
        volume=182284.0,
        source_ts_ns=_at(FRI, 14, 30),
    )
    events = await _history(_feed([], snapshot))
    books = [e for e in events if isinstance(e, BookState) and (len(e.bid_px) or len(e.ask_px))]
    assert books, "the session's figures give a profile"
    book = books[-1]
    prices = np.concatenate([book.bid_px, book.ask_px])
    assert len(prices) > 10, "the range is drawn, not one line"
    assert prices.min() == pytest.approx(1290.0, abs=0.5)
    assert prices.max() == pytest.approx(1330.0, abs=0.5)


@pytest.mark.asyncio
async def test_a_board_with_only_open_and_last_still_gives_a_profile() -> None:
    snapshot = _snapshot(last=1323.0, open=1300.0, volume=1000.0)
    events = await _history(_feed([], snapshot))
    books = [e for e in events if isinstance(e, BookState) and (len(e.bid_px) or len(e.ask_px))]
    assert books


@pytest.mark.asyncio
async def test_a_board_with_only_the_previous_close_draws_one_level_and_a_display_tick() -> None:
    snapshot = _snapshot(prev_close=26160.0)
    events = await _history(_feed([], snapshot))
    books = [e for e in events if isinstance(e, BookState) and (len(e.bid_px) or len(e.ask_px))]
    assert books
    assert float(np.concatenate([books[-1].bid_px, books[-1].ask_px])[0]) == pytest.approx(26160.0)
    tape = [e for e in events if isinstance(e, Trade)]
    assert len(tape) == 1
    assert (tape[0].price, tape[0].size, tape[0].venue) == (26160.0, 1.0, "synthetic")
    assert (tape[0].side, tape[0].side_src) == (SIDE_UNKNOWN, SIDE_SRC_NA)


def test_the_grid_folds_an_inferred_bar_split_into_its_delta() -> None:
    grid = Grid(
        GridCfg(
            tick=0.5,
            tick_multiple=1,
            dt_ns=1_000_000_000,
            p0=0.0,
            rows=64,
            ring_columns=16,
            mode=MODE_SYNTH_PROFILE,
        )
    )
    ts = 1_800_000_000 * 10**9
    grid.on_bar_sample(ts, 10.0, 10.0, 10.0, 10.0, 100.0, buy=60.0, sell=40.0)
    assert grid._vol_buy == 60.0 and grid._vol_sell == 40.0  # noqa: SLF001
    assert grid._cvd_cum == 20.0  # noqa: SLF001
    # A split larger than the volume is refused whole, never clipped.
    grid.on_bar_sample(ts, 10.0, 10.0, 10.0, 10.0, 10.0, buy=60.0, sell=40.0)
    assert grid._cvd_cum == 20.0  # noqa: SLF001
    # A sample without a split moves no delta, as before.
    grid.on_bar_sample(ts, 10.0, 10.0, 10.0, 10.0, 10.0)
    assert grid._cvd_cum == 20.0  # noqa: SLF001
