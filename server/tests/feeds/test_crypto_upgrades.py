"""Unit tests for the five high-leverage crypto server upgrades:
- Bybit/OKX supplementary liquidation parsers and capability rules
- Native Hyperliquid L2 feed normalization and routing
- Streaming microstructure detector (large_lot, iceberg, absorption)
- Multibook consolidated crypto order book aggregation and leg failover
- Crypto derivatives metrics (/api/crypto/derivatives) cache and aggregation
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator
from typing import Any

import numpy as np
import pytest
from starlette.testclient import TestClient

from flowmap_server.api.app import create_app
from flowmap_server.config import Config
from flowmap_server.core.microstructure import MicrostructureConfig, MicrostructureDetector
from flowmap_server.data.venues import venue_catalog
from flowmap_server.feeds.base import BookState, FeedEvent
from flowmap_server.feeds.crypto import CryptoFeed
from flowmap_server.feeds.crypto_derivatives import CryptoDerivatives
from flowmap_server.feeds.crypto_liquidations import (
    okx_inst_type,
    parse_bybit_liquidation,
    parse_okx_liquidation,
    supplementary_liquidation_spec,
)
from flowmap_server.feeds.hyperliquid import (
    HyperliquidFeed,
    hyperliquid_coin,
    parse_l2_book,
    parse_trades,
)
from flowmap_server.feeds.multibook import (
    LegSpec,
    MultiBookFeed,
    aggregate_books,
    multibook_legs,
)
from flowmap_server.feeds.router import build_feed
from flowmap_server.proto import events


def test_bybit_and_okx_supplementary_liquidation_specs_and_parsers() -> None:
    assert okx_inst_type("BTC-USDT") is None
    assert okx_inst_type("BTC-USDT-SWAP") == "SWAP"
    assert okx_inst_type("BTC-USDT-261225") == "FUTURES"
    assert okx_inst_type("BTC-USD-261225-90000-C") == "OPTION"

    bybit_spec = supplementary_liquidation_spec("bybit", "linear", "BTCUSDT")
    assert bybit_spec is not None
    assert bybit_spec.subscribe_payload == {"op": "subscribe", "args": ["allLiquidation.BTCUSDT"]}
    assert supplementary_liquidation_spec("bybit", "spot", "BTCUSDT") is None

    okx_spec = supplementary_liquidation_spec("okx", "", "BTC-USDT-SWAP")
    assert okx_spec is not None
    assert okx_spec.subscribe_payload["args"] == [
        {"channel": "liquidation-orders", "instType": "SWAP"}
    ]
    assert supplementary_liquidation_spec("okx", "", "BTC-USDT") is None

    okx_swap_feed = CryptoFeed("okx", "BTC-USDT-SWAP", market="", cfg=Config())
    assert "liquidation" in okx_swap_feed.capability["markers"]
    okx_spot_feed = CryptoFeed("okx", "BTC-USDT", market="", cfg=Config())
    assert "liquidation" not in okx_spot_feed.capability["markers"]

    now_ms = int(time.time() * 1000)
    bybit_markers = parse_bybit_liquidation(
        {
            "topic": "allLiquidation.BTCUSDT",
            "ts": now_ms,
            "data": [
                {"T": now_ms, "s": "BTCUSDT", "S": "Sell", "v": "1.25", "p": "95000.5"},
                {"T": now_ms, "s": "ETHUSDT", "S": "Buy", "v": "10", "p": "3200"},
            ],
        },
        expected_symbol="BTCUSDT",
    )
    assert len(bybit_markers) == 1
    assert bybit_markers[0].kind == "liquidation"
    assert bybit_markers[0].price == pytest.approx(95000.5)
    assert bybit_markers[0].size == pytest.approx(1.25)

    okx_markers = parse_okx_liquidation(
        {
            "arg": {"channel": "liquidation-orders", "instType": "SWAP"},
            "data": [
                {
                    "instId": "BTC-USDT-SWAP",
                    "details": [
                        {"side": "buy", "sz": "4.5", "bkPx": "94800", "ts": str(now_ms)}
                    ],
                },
                {
                    "instId": "ETH-USDT-SWAP",
                    "details": [
                        {"side": "sell", "sz": "2", "bkPx": "3100", "ts": str(now_ms)}
                    ],
                },
            ],
        },
        expected_symbol="BTC-USDT-SWAP",
    )
    assert len(okx_markers) == 1
    assert okx_markers[0].price == pytest.approx(94800.0)
    assert okx_markers[0].size == pytest.approx(4.5)


def test_hyperliquid_parsers_and_routing() -> None:
    assert hyperliquid_coin("BTCUSDT") == "BTC"
    assert hyperliquid_coin("ETH/USDC:USDC") == "ETH"
    assert hyperliquid_coin("SOL-USD") == "SOL"
    assert hyperliquid_coin("HYPE") == "HYPE"

    now_ms = int(time.time() * 1000)
    parsed = parse_l2_book(
        {
            "channel": "l2Book",
            "data": {
                "coin": "BTC",
                "time": now_ms,
                "levels": [
                    [{"px": "95000.0", "sz": "2.5"}, {"px": "94999.0", "sz": "4.0"}],
                    [{"px": "95001.0", "sz": "1.5"}, {"px": "95002.0", "sz": "3.0"}],
                ],
            },
        },
        expected_coin="BTC",
    )
    assert parsed is not None
    book, bbo = parsed
    assert list(book.bid_px) == [95000.0, 94999.0]
    assert list(book.ask_px) == [95001.0, 95002.0]
    assert bbo is not None
    assert bbo.bid_px == 95000.0 and bbo.ask_px == 95001.0

    trades = parse_trades(
        {
            "channel": "trades",
            "data": [
                {"coin": "BTC", "side": "B", "px": "95001.0", "sz": "0.75", "time": now_ms},
                {"coin": "BTC", "side": "A", "px": "95000.0", "sz": "0.5", "time": now_ms},
            ],
        },
        expected_coin="BTC",
    )
    assert len(trades) == 2
    assert trades[0].side == events.SIDE_BUY and trades[0].venue == "hyperliquid"
    assert trades[1].side == events.SIDE_SELL

    feed = build_feed(
        events.Subscribe(market="hyperliquid", symbol="BTCUSDT", mode="live"),
        Config(),
        realtime_sim=False,
    )
    assert isinstance(feed, HyperliquidFeed)
    assert feed.capability["depth"] == "L2"


def test_microstructure_detector_emits_large_lot_iceberg_and_absorption() -> None:
    detector = MicrostructureDetector(
        MicrostructureConfig(
            warmup_trades=10,
            large_lot_median_mult=6.0,
            large_lot_mad_mult=6.0,
            iceberg_min_reloads=2,
            iceberg_fill_ratio=1.2,
            iceberg_min_fill_mult=2.0,
            absorption_min_prints=4,
            absorption_median_mult=8.0,
        )
    )
    t0 = 1_700_000_000_000_000_000

    # Warm up rolling trade baseline with 10 normal prints of size 1.0.
    for i in range(10):
        out = detector.on_trade(
            events.Trade(
                ts_ns=t0 + i * 100_000_000,
                price=100.0,
                size=1.0,
                side=events.SIDE_BUY,
                side_src=events.SIDE_SRC_EXCHANGE,
                venue="binance",
            )
        )
        assert out == ()

    # Giant print triggers large_lot.
    giant = detector.on_trade(
        events.Trade(
            ts_ns=t0 + 2_000_000_000,
            price=101.0,
            size=15.0,
            side=events.SIDE_BUY,
            side_src=events.SIDE_SRC_EXCHANGE,
            venue="binance",
        )
    )
    assert any(m.kind == "large_lot" for m in giant)

    # Iceberg reload on resting ask @ 102.0 (visible 5.0 depleted & reloaded twice).
    def _book(ts: int, ask_sz: float) -> BookState:
        return BookState(
            ts_ns=ts,
            bid_px=np.asarray([101.5], dtype=np.float64),
            bid_sz=np.asarray([10.0], dtype=np.float64),
            ask_px=np.asarray([102.0], dtype=np.float64),
            ask_sz=np.asarray([ask_sz], dtype=np.float64),
        )

    detector.on_book(_book(t0 + 3_000_000_000, 5.0))
    detector.on_trade(
        events.Trade(
            ts_ns=t0 + 3_100_000_000,
            price=102.0,
            size=4.0,
            side=events.SIDE_BUY,
            side_src=events.SIDE_SRC_EXCHANGE,
            venue="binance",
        )
    )
    detector.on_book(_book(t0 + 3_200_000_000, 1.0))
    detector.on_book(_book(t0 + 3_300_000_000, 5.0))  # reload #1
    detector.on_trade(
        events.Trade(
            ts_ns=t0 + 3_400_000_000,
            price=102.0,
            size=4.0,
            side=events.SIDE_BUY,
            side_src=events.SIDE_SRC_EXCHANGE,
            venue="binance",
        )
    )
    detector.on_book(_book(t0 + 3_500_000_000, 1.0))
    ice_markers = detector.on_book(_book(t0 + 3_600_000_000, 5.0))  # reload #2
    assert any(m.kind == "iceberg" and m.price == pytest.approx(102.0) for m in ice_markers)

    # Absorption: repeated aggressive sells into holding bid @ 101.5.
    detector.on_book(_book(t0 + 6_000_000_000, 5.0))
    absorbed: list[events.Marker] = []
    for k in range(5):
        absorbed.extend(
            detector.on_trade(
                events.Trade(
                    ts_ns=t0 + 6_100_000_000 + k * 100_000_000,
                    price=101.5,
                    size=2.5,
                    side=events.SIDE_SELL,
                    side_src=events.SIDE_SRC_EXCHANGE,
                    venue="binance",
                )
            )
        )
    assert any(m.kind == "absorption" and m.price == pytest.approx(101.5) for m in absorbed)


def test_multibook_aggregation_legs_and_streaming() -> None:
    perp_legs = multibook_legs("multibook-perp", "BTCUSDT")
    assert [leg.market for leg in perp_legs] == [
        "binance-usdm",
        "bybit-linear",
        "okx",
        "hyperliquid",
    ]
    spot_legs = multibook_legs("multibook-spot", "ETHUSDT")
    assert [leg.market for leg in spot_legs] == [
        "binance-spot",
        "coinbase",
        "bybit-spot",
        "okx",
    ]

    t_now = 1_700_000_000_000_000_000
    books = {
        "binance-usdm": BookState(
            ts_ns=t_now,
            bid_px=np.asarray([100.0, 99.0], dtype=np.float64),
            bid_sz=np.asarray([3.0, 5.0], dtype=np.float64),
            ask_px=np.asarray([101.0], dtype=np.float64),
            ask_sz=np.asarray([2.0], dtype=np.float64),
        ),
        "bybit-linear": BookState(
            ts_ns=t_now,
            bid_px=np.asarray([100.0], dtype=np.float64),
            bid_sz=np.asarray([4.0], dtype=np.float64),
            ask_px=np.asarray([101.0, 102.0], dtype=np.float64),
            ask_sz=np.asarray([6.0, 1.0], dtype=np.float64),
        ),
        "stale-venue": BookState(
            ts_ns=t_now - 30_000_000_000,
            bid_px=np.asarray([100.0], dtype=np.float64),
            bid_sz=np.asarray([999.0], dtype=np.float64),
            ask_px=np.asarray([101.0], dtype=np.float64),
            ask_sz=np.asarray([999.0], dtype=np.float64),
        ),
    }
    merged, bbo, active = aggregate_books(books, ts_ns=t_now)
    assert merged is not None and bbo is not None
    assert active == ["binance-usdm", "bybit-linear"]
    assert merged.bid_px[0] == pytest.approx(100.0)
    assert merged.bid_sz[0] == pytest.approx(7.0)  # 3 + 4, excluding stale 999
    assert merged.ask_sz[0] == pytest.approx(8.0)  # 2 + 6
    assert bbo.bid_px == pytest.approx(100.0) and bbo.ask_px == pytest.approx(101.0)

    class _StubLeg:
        def __init__(self, leg: LegSpec) -> None:
            self.market = leg.market
            self.symbol = leg.symbol
            self.capability: dict[str, object] = {"depth": "L2", "tape": "tick"}

        async def events(self) -> AsyncIterator[FeedEvent]:
            yield BookState(
                ts_ns=t_now,
                bid_px=np.asarray([100.0], dtype=np.float64),
                bid_sz=np.asarray([2.0], dtype=np.float64),
                ask_px=np.asarray([101.0], dtype=np.float64),
                ask_sz=np.asarray([3.0], dtype=np.float64),
            )
            yield events.Trade(
                ts_ns=t_now,
                price=100.5,
                size=0.5,
                side=events.SIDE_BUY,
                side_src=events.SIDE_SRC_EXCHANGE,
                venue=self.market,
            )
            await asyncio.sleep(10)

    async def _collect() -> list[FeedEvent]:
        feed = MultiBookFeed(
            "BTCUSDT",
            Config(),
            market="multibook-perp",
            leg_factory=_StubLeg,
            emit_interval_s=0.01,
        )
        seen: list[FeedEvent] = []
        async for ev in feed.events():
            seen.append(ev)
            if any(isinstance(x, BookState) for x in seen) and any(
                isinstance(x, events.Trade) for x in seen
            ):
                break
        return seen

    got = asyncio.run(_collect())
    assert any(isinstance(x, BookState) for x in got)
    assert any(isinstance(x, events.Trade) for x in got)

    catalog_ids = [v.id for v in venue_catalog()]
    assert "multibook" in catalog_ids
    hl = next(v for v in venue_catalog() if v.id == "hyperliquid")
    assert hl.native is True and hl.depth == "L2"


def test_crypto_derivatives_endpoint_and_cache() -> None:
    calls: list[str] = []

    async def _fake_fetcher(base: str) -> list[dict[str, Any]]:
        calls.append(base)
        return [
            {
                "venue": "binance",
                "status": "ok",
                "markPrice": 95010.0,
                "indexPrice": 95000.0,
                "basisBps": 1.05,
                "fundingRate": 0.0001,
                "annualizedFundingPct": 10.95,
                "nextFundingMs": 1_700_028_800_000,
                "openInterest": 100_000.0,
                "openInterestUsd": 9_501_000_000.0,
            },
            {
                "venue": "hyperliquid",
                "status": "ok",
                "markPrice": 95020.0,
                "indexPrice": 95000.0,
                "basisBps": 2.11,
                "fundingRate": 0.00002,
                "annualizedFundingPct": 17.52,
                "nextFundingMs": 1_700_003_600_000,
                "openInterest": 20_000.0,
                "openInterestUsd": 1_900_400_000.0,
            },
        ]

    reader = CryptoDerivatives(fetcher=_fake_fetcher)
    app = create_app(Config(recording_enabled=False), crypto_derivatives=reader)
    with TestClient(app) as client:
        r1 = client.get("/api/crypto/derivatives", params={"market": "binance-usdm", "symbol": "BTCUSDT"})
        assert r1.status_code == 200
        body = r1.json()
        assert body["status"] == "ok"
        assert body["base"] == "BTC"
        assert body["primaryVenue"] == "binance"
        assert body["aggregate"]["activeVenues"] == 2
        assert body["aggregate"]["totalOpenInterestUsd"] == pytest.approx(11_401_400_000.0)

        # Second call hits TTL cache (still 1 fetch).
        r2 = client.get("/api/crypto/derivatives", params={"market": "multibook-perp", "symbol": "BTCUSDT"})
        assert r2.status_code == 200
        assert calls == ["BTC"]

        # Non-crypto market returns unsupported cleanly.
        r3 = client.get("/api/crypto/derivatives", params={"market": "equity", "symbol": "AAPL"})
        assert r3.status_code == 200
        assert r3.json()["status"] == "unsupported"
