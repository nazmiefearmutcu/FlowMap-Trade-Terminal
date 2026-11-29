"""The tape a polled market can show: sided prints from polls, and a closed session's own tape.

The world and asset feeds poll a publisher every few seconds, and a closed market shows the
session that ended. Neither has an exchange feed of prints with an aggressor flag, which is what
a crypto venue gives. This module is the one place those feeds build their tape from what was
published, with Crocodile's arithmetic (:mod:`crocodile.core.tape`):

- :class:`PollTape` turns successive snapshots into prints that never repeat, each sided by the
  quote rule where the publisher quotes and by the tick rule otherwise (Lee and Ready's order),
  or by the publisher's own aggressor flag when it states one.
- :func:`session_prints` turns a shown session's one-minute bars into prints (Crocodile's
  ``minute_bar_print``: the minute's volume at its close, the bar's time, venue ``bar``, the
  tick rule's side), or into display ticks for an instrument that trades no volume.
- :func:`closing_bbo`, :func:`last_price_print` and :func:`closing_print` are what a closed
  market can still put on its quote line and tape.
- :func:`split_bar_sample` gives a bar for the price overlay its volume split by the tick rule,
  so the delta of a session drawn from bars is ``inferred`` rather than missing.

Every print a closed market shows keeps the session's own time: nothing is stamped as if it
traded now.
"""

from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Sequence
from typing import NamedTuple

from crocodile.core.schema.enums import Side
from crocodile.core.schema.records import OHLCV as EqBar
from crocodile.core.tape import TickRule, bar_prints

from flowmap_server.core.session_common import SNAPSHOT_TAPE
from flowmap_server.feeds.base import BarSample, ts_ns_sane
from flowmap_server.feeds.equity_profile import _bar_ts
from flowmap_server.proto.events import (
    BBO,
    SIDE_BUY,
    SIDE_SELL,
    SIDE_SRC_INFERRED,
    SIDE_SRC_NA,
    SIDE_UNKNOWN,
    Trade,
)

from typing import TYPE_CHECKING
if TYPE_CHECKING:
    from crocodile.equity.universal.live.model import LivePrint, LiveSnapshot

__all__ = [
    "BAR_VENUE",
    "CLOSED_TAPE_PRINTS",
    "ENGINE_SIDE",
    "SYNTH_VENUE",
    "PollTape",
    "closing_bbo",
    "closing_print",
    "last_price_print",
    "session_prints",
    "split_bar_sample",
    "us_closing_quote",
    "CboeUsTape",
]

logger = logging.getLogger(__name__)

SYNTH_VENUE = "synthetic"
BAR_VENUE = "bar"
CLOSED_TAPE_PRINTS = SNAPSHOT_TAPE
"""A closed market's tape shows at most as many prints as the session's tape snapshot keeps."""
ENGINE_SIDE: dict[Side, int] = {Side.BUY: SIDE_BUY, Side.SELL: SIDE_SELL}


class _Point(NamedTuple):
    ts_ns: int
    close: float
    volume: float


def _sided(side: Side) -> tuple[int, int]:
    wire = ENGINE_SIDE.get(side)
    return (wire, SIDE_SRC_INFERRED) if wire is not None else (SIDE_UNKNOWN, SIDE_SRC_NA)


def quote_side(price: float, snapshot: LiveSnapshot) -> tuple[int, int]:
    """Quote rule against the publisher's own top of book; unknown between the quotes."""
    bid, ask = snapshot.best_bid, snapshot.best_ask
    if ask is not None and price >= ask.price:
        return SIDE_BUY, SIDE_SRC_INFERRED
    if bid is not None and price <= bid.price:
        return SIDE_SELL, SIDE_SRC_INFERRED
    return SIDE_UNKNOWN, SIDE_SRC_NA


class PollTape:
    """What successive polls of one listing add to its tape, never repeating a print.

    ``quote_rule`` is true for a book-tier feed (the publisher quotes a bid and an ask).
    """

    def __init__(self, *, quote_rule: bool, seed: float | None = None) -> None:
        self.quote_rule = quote_rule
        self.rule = TickRule(seed=seed)
        self.seen: set[tuple[int | None, float, float]] = set()
        self.last_key: tuple[int | None, float | None, float | None] | None = None
        self.last_volume: float | None = None
        self.last_price: float | None = None

    def classify(self, price: float, snapshot: LiveSnapshot | None) -> tuple[int, int]:
        """The quote rule where the publisher quotes, else the tick rule (Lee and Ready)."""
        tick = self.rule.classify(price)
        if snapshot is not None and self.quote_rule:
            side, src = quote_side(price, snapshot)
            if side != SIDE_UNKNOWN:
                return side, src
        return _sided(tick)

    def stated_or_classified(self, item: LivePrint, snapshot: LiveSnapshot | None) -> tuple[int, int]:
        """The publisher's own aggressor side when it states one, else :meth:`classify`."""
        wire = ENGINE_SIDE.get(item.side)
        if wire is not None:
            self.rule.classify(item.price)
            return wire, SIDE_SRC_INFERRED
        return self.classify(item.price, snapshot)

    def prints_of(self, snapshot: LiveSnapshot, now: int, synth_venue: str) -> list[Trade]:
        """The prints this poll adds to the tape."""
        out: list[Trade] = []
        if snapshot.prints:
            first_poll = not self.seen
            for item in snapshot.prints:
                key = (item.ts_ns, item.price, item.size)
                if key in self.seen:
                    continue
                self.seen.add(key)
                if first_poll and item is not snapshot.prints[-1]:
                    # A first poll's tape is history: it seeds the de-duplication and the tick
                    # rule; only its newest print, the publisher's last trade, opens the tape.
                    self.rule.classify(item.price)
                    continue
                ts = item.ts_ns if item.ts_ns is not None and ts_ns_sane(item.ts_ns, now_ns=now) else now
                side, src = self.stated_or_classified(item, snapshot)
                out.append(Trade(ts_ns=ts, price=item.price, size=item.size, side=side,
                                 side_src=src, venue=snapshot.source))
            if len(self.seen) > 4096:
                self.seen = {(i.ts_ns, i.price, i.size) for i in snapshot.prints}
        elif snapshot.last is not None and snapshot.last_size is not None:
            key3 = (snapshot.source_ts_ns, snapshot.last, snapshot.last_size)
            moved = (snapshot.volume is not None and self.last_volume is not None
                     and snapshot.volume > self.last_volume)
            # The first poll's last print opens the tape: it is the publisher's latest trade.
            if self.last_key is None or key3 != self.last_key or moved:
                side, src = self.classify(snapshot.last, snapshot)
                out.append(Trade(ts_ns=now, price=snapshot.last, size=snapshot.last_size,
                                 side=side, side_src=src, venue=snapshot.source))
            self.last_key = key3
        elif snapshot.last is not None:
            grown = (snapshot.volume - self.last_volume
                     if snapshot.volume is not None and self.last_volume is not None else None)
            if grown is not None and grown > 0.0:
                # The session volume grew by this much since the last poll: one print of that
                # size at the last price (Crocodile's volume-delta derivation).
                side, src = self.classify(snapshot.last, snapshot)
                out.append(Trade(ts_ns=now, price=snapshot.last, size=float(grown), side=side,
                                 side_src=src, venue=snapshot.source))
            elif self.last_price is None or snapshot.last != self.last_price:
                # No size is published for it: a display-only last-price tick. It moves the
                # tick rule but carries no side.
                self.rule.classify(snapshot.last)
                out.append(Trade(ts_ns=now, price=snapshot.last, size=1.0, side=SIDE_UNKNOWN,
                                 side_src=SIDE_SRC_NA, venue=synth_venue))
        if snapshot.volume is not None:
            self.last_volume = snapshot.volume
        if snapshot.last is not None:
            self.last_price = snapshot.last
        return out

    def publisher_prints(self, snapshot: LiveSnapshot, now: int) -> list[Trade]:
        """The publisher's own recent tape, as a closed market's tape when there are no bars."""
        out: list[Trade] = []
        for item in snapshot.prints:
            if item.ts_ns is None or not ts_ns_sane(item.ts_ns, now_ns=now):
                continue
            side, src = self.stated_or_classified(item, snapshot)
            out.append(Trade(ts_ns=item.ts_ns, price=item.price, size=item.size,
                             side=side, side_src=src, venue=snapshot.source))
        return out


def split_bar_sample(bar: EqBar, rule: TickRule) -> BarSample:
    """A bar for the price overlay, its whole volume given to the side its close ticked to.

    An uptick is buying and a downtick selling; an unchanged close repeats the side; the first
    bar and a bar with no tick to read move no delta (``cvd: inferred``).
    """
    close, volume = float(bar.close), float(bar.volume)
    side = rule.classify(close)
    buy = volume if side is Side.BUY and volume > 0.0 else 0.0
    sell = volume if side is Side.SELL and volume > 0.0 else 0.0
    return BarSample(_bar_ts(bar), float(bar.open), float(bar.high), float(bar.low), close,
                     volume, buy=buy, sell=sell)


def session_prints(bars: Sequence[EqBar], prev_close: float | None, *, unit: bool) -> list[Trade]:
    """The shown session's one-minute bars as prints, the newest :data:`CLOSED_TAPE_PRINTS`.

    Each bar that traded is one print of its volume at its close, stamped with the bar's own
    time, venue ``bar``, its side the tick rule's on consecutive closes seeded by the previous
    close. ``unit`` is an instrument whose bars carry no volume: each minute is then a display
    tick (size one, venue ``synthetic``) with the same side, a count of up and down minutes.
    """
    points = [
        _Point(_bar_ts(bar), float(bar.close),
               1.0 if unit and not float(bar.volume) > 0.0 else float(bar.volume))
        for bar in bars
        if bar.interval in (None, "", "1m")
    ]
    venue = SYNTH_VENUE if unit else BAR_VENUE
    out: list[Trade] = []
    for item in bar_prints(points, prev_close=prev_close, limit=CLOSED_TAPE_PRINTS):
        side, src = _sided(item.side)
        out.append(Trade(ts_ns=item.ts_ns, price=item.price, size=item.size, side=side,
                         side_src=src, venue=venue))
    return out


def closing_print(bars: Sequence[EqBar]) -> Trade | None:
    """The last minute of the shown session that traded, as one display print (venue ``bar``).

    A session known only by its whole-day bar gives none: a day's volume is not a print.
    """
    for bar in reversed(bars):
        if bar.interval != "1m":
            continue
        if math.isfinite(bar.close) and bar.close > 0.0 and bar.volume > 0.0:
            return Trade(ts_ns=_bar_ts(bar), price=float(bar.close), size=float(bar.volume),
                         side=SIDE_UNKNOWN, side_src=SIDE_SRC_NA, venue=BAR_VENUE)
    return None


def closing_bbo(snapshot: LiveSnapshot, ts_ns: int) -> BBO | None:
    """The closing quote, when the publisher states both sides with sizes."""
    bid, ask = snapshot.best_bid, snapshot.best_ask
    if bid is None or ask is None or bid.size is None or ask.size is None:
        return None
    bpx, apx, bsz, asz = float(bid.price), float(ask.price), float(bid.size), float(ask.size)
    if not all(math.isfinite(v) for v in (bpx, apx, bsz, asz)):
        return None
    if not (bpx > 0.0 and apx >= bpx and bsz >= 0.0 and asz >= 0.0):
        return None
    return BBO(ts_ns=ts_ns, bid_px=bpx, bid_sz=bsz, ask_px=apx, ask_sz=asz)


def last_price_print(snapshot: LiveSnapshot, last_bar_ts: int, now: int) -> Trade | None:
    """The publisher's last known price as one print: sized when it states the size, else a
    display tick (size one, venue ``synthetic``)."""
    last = snapshot.last_known
    if last is None or not (math.isfinite(last) and last > 0.0):
        return None
    stamp = snapshot.source_ts_ns
    if stamp is None or not ts_ns_sane(stamp, now_ns=now):
        stamp = last_bar_ts or snapshot.captured_ns
    size = snapshot.last_size if snapshot.last is not None else None
    sized = size is not None and size > 0.0
    return Trade(ts_ns=stamp, price=float(last), size=float(size) if sized and size else 1.0,
                 side=SIDE_UNKNOWN, side_src=SIDE_SRC_NA,
                 venue=snapshot.source if sized else SYNTH_VENUE)


async def us_closing_quote(symbol: str, timeout_s: float = 8.0) -> BBO | None:
    """Cboe BZX's quote for a US listing when its book is quoted (extended hours), else None."""
    from crocodile.equity.universal.live.model import LiveListing

    from flowmap_server.feeds.global_equity import live_feed

    try:
        snapshot = await asyncio.wait_for(
            live_feed().poll(LiveListing(mic="XNAS", local_symbol=symbol)), timeout_s
        )
    except asyncio.CancelledError:
        raise
    except Exception:  # a closing quote is an enhancement; never fail the boot
        logger.debug("closing quote unavailable for %s", symbol, exc_info=True)
        return None
    if snapshot is None or snapshot.source != "cboe_bzx":
        return None
    return closing_bbo(snapshot, snapshot.captured_ns)


class CboeUsTape:
    """The keyless US tier's live quote and prints, from Cboe BZX's own book.

    The keyless tier draws a synthetic volume-at-price profile from Yahoo's bars; its quote line
    and tape used to be a display-only last price. During the session Cboe BZX states a real top
    of book with sizes and its own prints for every US listing, so the quote line shows that
    book (``BBO``) and the tape shows BZX's volume between polls, each print sided by the quote
    rule against BZX's quotes and the tick rule between them. The prints are BZX's, a fraction
    of the consolidated tape, and carry the venue ``cboe_bzx``. Outside the session BZX quotes
    zero and the feed falls back to its display-only price.
    """

    def __init__(self, symbol: str) -> None:
        self.symbol = symbol.upper()
        self.tape = PollTape(quote_rule=True)
        self.snapshot: LiveSnapshot | None = None

    async def poll(self) -> float | None:
        """The reference price (BZX's mid, or its last), or ``None`` when BZX has nothing."""
        from crocodile.equity.universal.live.model import LiveListing

        from flowmap_server.feeds.global_equity import live_feed

        self.snapshot = None
        try:
            answer = await live_feed().poll(LiveListing(mic="XNAS", local_symbol=self.symbol))
        except asyncio.CancelledError:
            raise
        except Exception:  # BZX is an enhancement; the display price stands in
            logger.debug("cboe bzx poll failed for %s", self.symbol, exc_info=True)
            return None
        if answer is None or answer.source != "cboe_bzx" or not (answer.best_bid and answer.best_ask):
            return None
        self.snapshot = answer
        return answer.reference_price

    def events(self, now: int) -> list[BBO | Trade] | None:
        """The quote and the prints of the last poll, or ``None`` when BZX did not answer."""
        snapshot = self.snapshot
        if snapshot is None:
            return None
        out: list[BBO | Trade] = []
        quote = closing_bbo(snapshot, now)
        if quote is not None:
            out.append(quote)
        out.extend(self.tape.prints_of(snapshot, now, SYNTH_VENUE))
        return out
