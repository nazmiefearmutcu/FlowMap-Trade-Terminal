"""The tape helpers of the polled feeds (``feeds.session_tape``), network-free."""

from __future__ import annotations

from crocodile.equity.universal.live.model import LiveLevel, LiveListing, LivePrint, LiveSnapshot

from flowmap_server.feeds.session_tape import (
    CboeUsTape,
    PollTape,
    closing_bbo,
    last_price_print,
)
from flowmap_server.proto.events import (
    BBO,
    SIDE_BUY,
    SIDE_SELL,
    SIDE_SRC_INFERRED,
    SIDE_SRC_NA,
    SIDE_UNKNOWN,
    Trade,
)

NOW = 1_800_000_000 * 10**9


def _snap(**fields: object) -> LiveSnapshot:
    base: dict[str, object] = {
        "source": "cboe_bzx",
        "listing": LiveListing(mic="XNAS", local_symbol="AAPL"),
        "symbol_raw": "AAPL",
        "captured_ns": NOW,
    }
    base.update(fields)
    return LiveSnapshot(**base)  # type: ignore[arg-type]


def _book(last: float, volume: float) -> LiveSnapshot:
    return _snap(
        last=last, volume=volume, bids=(LiveLevel(100.0, 300.0),), asks=(LiveLevel(100.02, 200.0),)
    )


def test_volume_between_polls_is_one_print_sided_by_the_quote_rule() -> None:
    tape = PollTape(quote_rule=True)
    # The first poll has no earlier volume to difference: one display tick opens the tape.
    (opening,) = tape.prints_of(_book(100.02, 1000.0), NOW, "synthetic")
    assert (opening.size, opening.venue, opening.side_src) == (1.0, "synthetic", SIDE_SRC_NA)
    (at_ask,) = tape.prints_of(_book(100.02, 1500.0), NOW + 1, "synthetic")
    assert (at_ask.size, at_ask.side, at_ask.side_src, at_ask.venue) == (
        500.0,
        SIDE_BUY,
        SIDE_SRC_INFERRED,
        "cboe_bzx",
    )
    (at_bid,) = tape.prints_of(_book(100.0, 1600.0), NOW + 2, "synthetic")
    assert (at_bid.size, at_bid.side) == (100.0, SIDE_SELL)
    # Between the quotes the tick rule decides: 100.01 is an uptick from 100.0.
    (between,) = tape.prints_of(_book(100.01, 1650.0), NOW + 3, "synthetic")
    assert (between.side, between.side_src) == (SIDE_BUY, SIDE_SRC_INFERRED)


def test_a_published_aggressor_side_is_kept() -> None:
    tape = PollTape(quote_rule=False)
    from crocodile.core.schema.enums import Side

    prints = (
        LivePrint(price=10.0, size=1.0, ts_ns=NOW - 2, side=Side.SELL),
        LivePrint(price=10.5, size=2.0, ts_ns=NOW - 1, side=Side.SELL),
    )
    out = tape.prints_of(_snap(prints=prints), NOW, "synthetic")
    # The first poll's history seeds the de-duplication; its newest print opens the tape.
    assert [(t.price, t.side) for t in out] == [(10.5, SIDE_SELL)]


def test_cboe_us_tape_states_the_quote_and_the_prints_of_its_last_poll() -> None:
    tape = CboeUsTape("aapl")
    assert tape.symbol == "AAPL"
    assert tape.events(NOW) is None
    tape.snapshot = _book(100.02, 1000.0)
    first = tape.events(NOW)
    assert first is not None
    assert isinstance(first[0], BBO)
    assert (first[0].bid_px, first[0].bid_sz, first[0].ask_px, first[0].ask_sz) == (
        100.0,
        300.0,
        100.02,
        200.0,
    )
    tape.snapshot = _book(100.02, 1200.0)
    second = tape.events(NOW + 1)
    assert second is not None
    trades = [e for e in second if isinstance(e, Trade)]
    assert [(t.size, t.side) for t in trades] == [(200.0, SIDE_BUY)]


def test_a_price_only_quote_is_no_bbo_and_a_previous_close_is_a_display_tick() -> None:
    priced = _snap(last=5.0, bids=(LiveLevel(4.9, None),), asks=(LiveLevel(5.1, None),))
    assert closing_bbo(priced, NOW) is None
    closed = _snap(source="site_aix", prev_close=26160.0)
    tick = last_price_print(closed, 0, NOW)
    assert tick is not None
    assert (tick.price, tick.size, tick.venue, tick.side, tick.side_src) == (
        26160.0,
        1.0,
        "synthetic",
        SIDE_UNKNOWN,
        SIDE_SRC_NA,
    )
