"""Real-time order-flow microstructure detector (large lots, icebergs, absorption).

Pure, allocation-light, O(K) state machine fed by live ``BookState`` and
``Trade`` events at the ``Session`` boundary. Never invents data or mutates the
underlying book:

- ``large_lot``: aggressive prints that significantly exceed the rolling trade
  size distribution (median + MAD) after warmup, with per-bucket cooldown.
- ``iceberg`` (incremental ``L2`` only): repeated resting size replenishment at
  the exact same price level while aggressive trades actively trade through it.
- ``absorption`` (incremental ``L2`` only): sustained aggressive volume hitting
  a bid/ask level within a short window while the resting quote holds its price
  rather than breaking through.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

from flowmap_server.feeds.base import BookState
from flowmap_server.proto import events

__all__ = ["MicrostructureConfig", "MicrostructureDetector"]

_NS_PER_SEC = 1_000_000_000


@dataclass(frozen=True)
class MicrostructureConfig:
    """Tunable thresholds for the streaming microstructure detector."""

    enable_iceberg: bool = True
    enable_absorption: bool = True
    top_levels: int = 24
    # Large-lot detection
    size_window: int = 120
    warmup_trades: int = 20
    large_lot_median_mult: float = 8.0
    large_lot_mad_mult: float = 10.0
    large_lot_cooldown_ns: int = 2 * _NS_PER_SEC
    # Iceberg reload detection
    iceberg_window_ns: int = 15 * _NS_PER_SEC
    iceberg_min_reloads: int = 2
    iceberg_fill_ratio: float = 1.5
    iceberg_min_fill_mult: float = 4.0
    iceberg_cooldown_ns: int = 8 * _NS_PER_SEC
    # Absorption detection
    absorption_window_ns: int = 5 * _NS_PER_SEC
    absorption_min_prints: int = 5
    absorption_median_mult: float = 12.0
    absorption_cooldown_ns: int = 6 * _NS_PER_SEC


@dataclass
class _LevelWatch:
    """Tracked resting liquidity & aggressive hits at one price level."""

    side: int  # SIDE_BUY (resting bid) or SIDE_SELL (resting ask)
    first_ts_ns: int
    last_ts_ns: int
    initial_visible: float
    last_visible: float
    min_visible: float
    filled_volume: float = 0.0
    reload_count: int = 0
    depleted: bool = False


@dataclass
class _TouchBucket:
    """Short-window aggressive hits against one defending side at a price."""

    price: float
    window_start_ns: int
    last_ts_ns: int
    volume: float
    prints: int


def _price_key(price: float) -> int:
    """Deterministic integer key for exact price matching (8 decimal precision)."""
    return round(price * 1e8)


def _median(values: list[float]) -> float:
    n = len(values)
    if n == 0:
        return 0.0
    ordered = sorted(values)
    mid = n // 2
    if n % 2 == 1:
        return ordered[mid]
    return 0.5 * (ordered[mid - 1] + ordered[mid])


class MicrostructureDetector:
    """Streaming order-flow microstructure detector for live L2 sessions."""

    def __init__(self, cfg: MicrostructureConfig | None = None) -> None:
        self._cfg = cfg or MicrostructureConfig()
        self._sizes: deque[float] = deque(maxlen=self._cfg.size_window)
        self._cached_median: float = 0.0
        self._cached_mad: float = 0.0
        self._stats_dirty: bool = True
        self._last_bid: float = 0.0
        self._last_ask: float = 0.0
        self._book_levels: dict[tuple[int, int], float] = {}
        self._watches: dict[tuple[int, int], _LevelWatch] = {}
        self._touch_bid: _TouchBucket | None = None
        self._touch_ask: _TouchBucket | None = None
        self._cooldowns: dict[tuple[str, int], int] = {}

    @property
    def active_kinds(self) -> tuple[str, ...]:
        kinds: list[str] = ["large_lot"]
        if self._cfg.enable_iceberg:
            kinds.append("iceberg")
        if self._cfg.enable_absorption:
            kinds.append("absorption")
        return tuple(kinds)

    def _baseline(self) -> tuple[float, float]:
        if self._stats_dirty:
            vals = list(self._sizes)
            med = _median(vals)
            mad = _median([abs(v - med) for v in vals]) if vals else 0.0
            self._cached_median = med
            self._cached_mad = mad
            self._stats_dirty = False
        return self._cached_median, self._cached_mad

    def _in_cooldown(self, kind: str, bucket: int, ts_ns: int, cooldown_ns: int) -> bool:
        key = (kind, bucket)
        prev = self._cooldowns.get(key)
        if prev is not None and ts_ns - prev < cooldown_ns:
            return True
        self._cooldowns[key] = ts_ns
        if len(self._cooldowns) > 256:
            cutoff = ts_ns - max(
                self._cfg.iceberg_cooldown_ns,
                self._cfg.absorption_cooldown_ns,
                self._cfg.large_lot_cooldown_ns,
            )
            self._cooldowns = {k: v for k, v in self._cooldowns.items() if v >= cutoff}
        return False

    def on_book(self, ev: BookState) -> tuple[events.Marker, ...]:
        """Update top-K resting levels and emit iceberg markers on reload."""
        k = self._cfg.top_levels
        new_levels: dict[tuple[int, int], float] = {}
        n_bids = min(k, len(ev.bid_px), len(ev.bid_sz))
        n_asks = min(k, len(ev.ask_px), len(ev.ask_sz))

        best_bid = 0.0
        for i in range(n_bids):
            px = float(ev.bid_px[i])
            sz = float(ev.bid_sz[i])
            if math.isfinite(px) and px > 0 and math.isfinite(sz) and sz > 0:
                if px > best_bid:
                    best_bid = px
                new_levels[(events.SIDE_BUY, _price_key(px))] = sz

        best_ask = 0.0
        for i in range(n_asks):
            px = float(ev.ask_px[i])
            sz = float(ev.ask_sz[i])
            if math.isfinite(px) and px > 0 and math.isfinite(sz) and sz > 0:
                if best_ask == 0.0 or px < best_ask:
                    best_ask = px
                new_levels[(events.SIDE_SELL, _price_key(px))] = sz

        if best_bid > 0:
            self._last_bid = best_bid
        if best_ask > 0:
            self._last_ask = best_ask

        self._book_levels = new_levels
        if not self._cfg.enable_iceberg or not self._watches:
            return ()

        emitted: list[events.Marker] = []
        expired: list[tuple[int, int]] = []
        ts_ns = ev.ts_ns
        win_ns = self._cfg.iceberg_window_ns
        med, _ = self._baseline()

        for key, watch in self._watches.items():
            if ts_ns - watch.last_ts_ns > win_ns:
                expired.append(key)
                continue
            cur_sz = new_levels.get(key, 0.0)
            if cur_sz <= 0:
                watch.last_visible = 0.0
                watch.min_visible = 0.0
                watch.depleted = True
                continue
            if cur_sz < watch.last_visible * 0.85:
                watch.depleted = True
            if cur_sz < watch.min_visible:
                watch.min_visible = cur_sz
            # A genuine reload restores resting size after trades hit this price.
            if (
                watch.depleted
                and watch.filled_volume > 0
                and cur_sz >= max(watch.last_visible * 1.15, watch.min_visible * 1.25)
            ):
                watch.reload_count += 1
                watch.depleted = False
                watch.min_visible = cur_sz
                min_fill = max(
                    watch.initial_visible * self._cfg.iceberg_fill_ratio,
                    med * self._cfg.iceberg_min_fill_mult if med > 0 else 0.0,
                )
                if (
                    watch.reload_count >= self._cfg.iceberg_min_reloads
                    and watch.filled_volume >= min_fill
                ):
                    px_key = key[1]
                    if not self._in_cooldown(
                        "iceberg", px_key, ts_ns, self._cfg.iceberg_cooldown_ns
                    ):
                        px = px_key / 1e8
                        side_word = "bid" if watch.side == events.SIDE_BUY else "ask"
                        emitted.append(
                            events.Marker(
                                ts_ns=ts_ns,
                                kind="iceberg",
                                text=(
                                    f"iceberg {side_word} {watch.filled_volume:g} "
                                    f"({watch.reload_count}x) @ {px:g}"
                                ),
                                price=px,
                                size=watch.filled_volume,
                            )
                        )
                        expired.append(key)
            watch.last_visible = cur_sz

        for key in expired:
            self._watches.pop(key, None)

        return tuple(emitted) if emitted else ()

    def on_trade(self, ev: events.Trade) -> tuple[events.Marker, ...]:
        """Process one live trade for large-lot, iceberg-fill, and absorption."""
        if not (math.isfinite(ev.price) and ev.price > 0 and math.isfinite(ev.size) and ev.size > 0):
            return ()

        emitted: list[events.Marker] = []
        ts_ns = ev.ts_ns
        px_key = _price_key(ev.price)

        # Evaluate large-lot against the distribution BEFORE adding this print so
        # a single giant print does not dilute its own baseline.
        if len(self._sizes) >= self._cfg.warmup_trades:
            med, mad = self._baseline()
            if med > 0:
                threshold = max(
                    med * self._cfg.large_lot_median_mult,
                    med + mad * self._cfg.large_lot_mad_mult,
                )
                if ev.size >= threshold and not self._in_cooldown(
                    "large_lot", px_key, ts_ns, self._cfg.large_lot_cooldown_ns
                ):
                    side_word = (
                        "buy"
                        if ev.side == events.SIDE_BUY
                        else ("sell" if ev.side == events.SIDE_SELL else "trade")
                    )
                    emitted.append(
                        events.Marker(
                            ts_ns=ts_ns,
                            kind="large_lot",
                            text=f"large_lot {side_word} {ev.size:g} @ {ev.price:g}",
                            price=ev.price,
                            size=ev.size,
                        )
                    )

        self._sizes.append(ev.size)
        self._stats_dirty = True

        # Track fills hitting resting passive liquidity for iceberg reload detection.
        if self._cfg.enable_iceberg and ev.side in (events.SIDE_BUY, events.SIDE_SELL):
            passive_side = events.SIDE_SELL if ev.side == events.SIDE_BUY else events.SIDE_BUY
            key = (passive_side, px_key)
            visible = self._book_levels.get(key)
            watch = self._watches.get(key)
            if watch is not None:
                watch.filled_volume += ev.size
                watch.last_ts_ns = ts_ns
                if visible is not None and watch.filled_volume >= watch.initial_visible * 0.5:
                    watch.depleted = True
            elif visible is not None and visible > 0:
                if len(self._watches) >= 64:
                    oldest_key = min(self._watches, key=lambda item: self._watches[item].last_ts_ns)
                    self._watches.pop(oldest_key, None)
                self._watches[key] = _LevelWatch(
                    side=passive_side,
                    first_ts_ns=ts_ns,
                    last_ts_ns=ts_ns,
                    initial_visible=visible,
                    last_visible=visible,
                    min_visible=visible,
                    filled_volume=ev.size,
                    depleted=ev.size >= visible * 0.5,
                )

        # Track aggressive volume hitting the touch while passive book holds price.
        if self._cfg.enable_absorption and ev.side in (events.SIDE_BUY, events.SIDE_SELL):
            marker = self._update_absorption(ev, px_key)
            if marker is not None:
                emitted.append(marker)

        return tuple(emitted) if emitted else ()

    def _update_absorption(self, ev: events.Trade, px_key: int) -> events.Marker | None:
        ts_ns = ev.ts_ns
        win_ns = self._cfg.absorption_window_ns
        med, _ = self._baseline()

        if ev.side == events.SIDE_SELL:
            # Aggressive selling absorbed by resting bid holding at/above trade price.
            holding = self._last_bid > 0 and self._last_bid >= ev.price
            bucket = self._touch_bid
            if (
                bucket is None
                or abs(bucket.price - ev.price) > 1e-9
                or ts_ns - bucket.window_start_ns > win_ns
            ):
                bucket = _TouchBucket(
                    price=ev.price,
                    window_start_ns=ts_ns,
                    last_ts_ns=ts_ns,
                    volume=ev.size,
                    prints=1,
                )
                self._touch_bid = bucket
            else:
                bucket.volume += ev.size
                bucket.prints += 1
                bucket.last_ts_ns = ts_ns
            passive_word = "bid"
        else:
            # Aggressive buying absorbed by resting ask holding at/below trade price.
            holding = self._last_ask > 0 and self._last_ask <= ev.price
            bucket = self._touch_ask
            if (
                bucket is None
                or abs(bucket.price - ev.price) > 1e-9
                or ts_ns - bucket.window_start_ns > win_ns
            ):
                bucket = _TouchBucket(
                    price=ev.price,
                    window_start_ns=ts_ns,
                    last_ts_ns=ts_ns,
                    volume=ev.size,
                    prints=1,
                )
                self._touch_ask = bucket
            else:
                bucket.volume += ev.size
                bucket.prints += 1
                bucket.last_ts_ns = ts_ns
            passive_word = "ask"

        if (
            holding
            and len(self._sizes) >= self._cfg.warmup_trades
            and med > 0
            and bucket.prints >= self._cfg.absorption_min_prints
            and bucket.volume >= med * self._cfg.absorption_median_mult
            and not self._in_cooldown(
                "absorption", px_key, ts_ns, self._cfg.absorption_cooldown_ns
            )
        ):
            vol = bucket.volume
            if ev.side == events.SIDE_SELL:
                self._touch_bid = None
            else:
                self._touch_ask = None
            return events.Marker(
                ts_ns=ts_ns,
                kind="absorption",
                text=f"absorption {passive_word} {vol:g} @ {ev.price:g}",
                price=ev.price,
                size=vol,
            )
        return None
